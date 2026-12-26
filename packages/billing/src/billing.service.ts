import { recordAudit } from '@advisor/audit';
import {
  type BillingAccess,
  type BillingOverview,
  type CancelSubscriptionRequest,
  type Checkout,
  ErrorCodes,
  type Invoice,
  type Plan,
  type StartCheckoutRequest,
  type SubscriptionStatus,
} from '@advisor/contracts';
import { AppError, type Clock, isUuid, type Logger, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import {
  claimEvent,
  findProviderCustomer,
  finishEvent,
  type PaymentProvider,
  recordPayment,
  saveProviderCustomer,
} from '@advisor/payments';
import type pg from 'pg';
import { currentPlans, currentTrial, versionTerms } from './catalog';
import {
  findCheckout,
  getInvoice,
  getPrice,
  getSubscription,
  getVersion,
  type InvoiceRow,
  listInvoices,
  openInvoice,
  type PriceRow,
  type Queryable,
  type SubscriptionRow,
  toCheckout,
  toInvoice,
  toPrice,
} from './repository';
import { addInterval, DAY_MS, nextStep, type Step } from './schedule';
import {
  accessOf,
  type BillingActorType,
  invalidState,
  type SubscriptionEvent,
  transition,
} from './states';

export interface BillingActor {
  orgId: string;
  userId: string;
}
export interface BillingMeta {
  requestId?: string | null;
  ip?: string | null;
}

export interface BillingServiceDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  /** Ausente: contratação pelo app desligada (P-02). */
  provider?: PaymentProvider | undefined;
  appUrl: string;
  /**
   * Chamado na MESMA transação de toda mudança de assinatura: é como os entitlements são
   * recalculados sem o billing os conhecer (T-142). Falhou, a mudança também não fica.
   */
  onChanged: (client: Queryable, orgId: string, now: Date) => Promise<void>;
}

type Cause = { type: BillingActorType; id?: string | null } & BillingMeta;
const SYSTEM: Cause = { type: 'system' };

export type NoticeKind =
  | 'trial_ending'
  | 'trial_ended'
  | 'invoice_open'
  | 'payment_confirmed'
  | 'past_due'
  | 'suspended'
  | 'cancelled';

type Patch = Partial<Omit<SubscriptionRow, 'id' | 'status' | 'created_at'>>;

const notFound = (what: string) => new AppError('not_found', ErrorCodes.NOT_FOUND, what);
const priceUnavailable = () =>
  new AppError(
    'conflict',
    ErrorCodes.BILLING_PRICE_UNAVAILABLE,
    'Este preço não está mais disponível. Escolha o plano de novo.',
  );

const INTERVAL_LABEL = { month: 'mensal', year: 'anual' } as const;

/**
 * Vida comercial do cliente: teste, contratação, renovação, atraso, suspensão, cancelamento e volta
 * (docs/BILLING.md). Toda mudança trava a organização (`FOR UPDATE`), então duas ações ao mesmo
 * tempo (a pessoa cancela enquanto o pagamento chega) acontecem uma depois da outra.
 */
export class BillingService {
  constructor(private readonly deps: BillingServiceDeps) {}

  // --- Consulta ------------------------------------------------------------

  async plans(): Promise<Plan[]> {
    return withTenant(this.deps.pool, {}, ({ client }) =>
      currentPlans(client, this.deps.clock.now()),
    );
  }

  async access(orgId: string): Promise<BillingAccess> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const sub = await getSubscription(client, orgId);
      const status = sub?.status ?? null;
      const endsAt =
        sub?.status === 'TRIALING'
          ? sub.trial_ends_at
          : sub?.cancel_at_period_end
            ? sub.current_period_end
            : null;
      return { access: accessOf(status), status, endsAt: endsAt?.toISOString() ?? null };
    });
  }

  async overview(orgId: string): Promise<BillingOverview> {
    const now = this.deps.clock.now();
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const sub = await getSubscription(client, orgId);
      const invoice = await openInvoice(client, orgId);
      const checkout = await findCheckout(client, orgId, 'open');
      const price = sub?.price_id ? await getPrice(client, sub.price_id, now) : null;
      const pending = sub?.pending_price_id
        ? await getPrice(client, sub.pending_price_id, now)
        : null;
      const version = sub?.plan_version_id ? await getVersion(client, sub.plan_version_id) : null;
      const checkoutInvoice = checkout
        ? await getInvoice(client, orgId, checkout.invoice_id)
        : null;
      const { provider } = this.deps;
      return {
        access: accessOf(sub?.status ?? null),
        subscription: sub && {
          id: sub.id,
          status: sub.status,
          plan: version && { name: version.name, price: price && toPrice(price) },
          pendingPlan: pending && { name: pending.plan_name, price: toPrice(pending) },
          trialEndsAt: sub.trial_ends_at?.toISOString() ?? null,
          currentPeriodEnd: sub.current_period_end?.toISOString() ?? null,
          cancelAtPeriodEnd: sub.cancel_at_period_end,
          suspendsAt:
            sub.status === 'PAST_DUE' && version?.grace_days != null
              ? new Date(sub.past_due_at!.getTime() + version.grace_days * DAY_MS).toISOString()
              : null,
          endedAt: sub.ended_at?.toISOString() ?? null,
          simulated: sub.simulated,
        },
        openInvoice: invoice && toInvoice(invoice),
        openCheckout: checkout && toCheckout(checkout, checkoutInvoice!, now),
        checkout: { available: Boolean(provider), simulated: provider?.simulated ?? false },
      };
    });
  }

  async invoices(orgId: string): Promise<Invoice[]> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) =>
      (await listInvoices(client, orgId)).map(toInvoice),
    );
  }

  async getCheckout(orgId: string, id: string): Promise<Checkout> {
    return withTenant(this.deps.pool, { orgId }, ({ client }) =>
      this.readCheckout(client, orgId, id),
    );
  }

  // --- Ações do cliente ------------------------------------------------------

  /** Organização nova com o teste ligado: chamado na transação que a cria. */
  async startTrial(client: Queryable, actor: BillingActor, meta: BillingMeta = {}): Promise<void> {
    const now = this.deps.clock.now();
    const trial = await currentTrial(client, now);
    if (!trial) {
      this.deps.logger.error('teste ligado, mas o catálogo não tem plano de teste publicado');
      throw new AppError(
        'unavailable',
        ErrorCodes.BILLING_TRIAL_UNAVAILABLE,
        'O período de teste está indisponível no momento. Tente mais tarde.',
      );
    }
    const sub = await getSubscription(client, actor.orgId);
    await this.move(client, actor.orgId, sub, 'trial_started', this.user(actor, meta), {
      plan_version_id: trial.versionId,
      trial_ends_at: new Date(now.getTime() + trial.days * DAY_MS),
    });
  }

  /**
   * Contrata um preço ou abre o pagamento de uma fatura (E07-01). Só cria o pedido: quem ativa é o
   * webhook confirmado. A chamada ao provedor fica fora da transação; se falhar, repetir com a mesma
   * chave continua do mesmo ponto.
   */
  async startCheckout(
    actor: BillingActor,
    input: StartCheckoutRequest,
    idempotencyKey: string,
    meta: BillingMeta = {},
  ): Promise<Checkout> {
    const { provider, pool } = this.deps;
    if (!provider) {
      throw new AppError(
        'conflict',
        ErrorCodes.BILLING_CHECKOUT_UNAVAILABLE,
        'A contratação pelo app ainda não está disponível.',
      );
    }
    const { orgId } = actor;
    const now = this.deps.clock.now();
    const prepared = await withTenant(pool, { orgId }, async ({ client }) => {
      await this.lock(client, orgId);
      const existing = await findCheckout(client, orgId, { key: idempotencyKey });
      if (existing) {
        const invoice = (await getInvoice(client, orgId, existing.invoice_id))!;
        const same =
          'priceId' in input ? invoice.price_id === input.priceId : invoice.id === input.invoiceId;
        if (!same || existing.provider !== provider.name) {
          throw new AppError(
            'conflict',
            ErrorCodes.IDEMPOTENCY_KEY_INVALID,
            'Esta chave já foi usada em outro pedido.',
          );
        }
        const customer = await findProviderCustomer(client, orgId, provider.name);
        return { id: existing.id, invoice, customer, row: existing };
      }
      const invoice =
        'priceId' in input
          ? await this.openContract(client, actor, input.priceId, meta)
          : await this.payableInvoice(client, orgId, input.invoiceId);
      const id = newId();
      await client.query(
        `INSERT INTO checkout_sessions
           (id, organization_id, invoice_id, provider, idempotency_key, simulated, created_by,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
        [
          id,
          orgId,
          invoice.id,
          provider.name,
          idempotencyKey,
          provider.simulated,
          actor.userId,
          now,
        ],
      );
      await client.query(
        'UPDATE invoices SET simulated = $2, updated_at = $3 WHERE id = $1 AND organization_id = $4',
        [invoice.id, provider.simulated, now, orgId],
      );
      await recordAudit(client, {
        organizationId: orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'billing.checkout_started',
        targetType: 'invoice',
        targetId: invoice.id,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { provider: provider.name, simulated: provider.simulated },
      });
      const customer = await findProviderCustomer(client, orgId, provider.name);
      return { id, invoice, customer, row: null };
    });

    const { row, invoice } = prepared;
    if (!row || (row.status === 'open' && !row.provider_checkout_id)) {
      let customerId = prepared.customer;
      let created;
      try {
        customerId ??= (await provider.createCustomer({ organizationId: orgId }))
          .providerCustomerId;
        created = await provider.createCheckout({
          reference: prepared.id,
          providerCustomerId: customerId,
          description: invoice.description,
          amountCents: Number(invoice.amount_cents),
          currency: invoice.currency,
          returnUrl: this.screenUrl(orgId),
        });
      } catch (err) {
        this.deps.logger.error(
          { orgId, provider: provider.name, err: { message: (err as Error).message } },
          'provedor de pagamento não criou a contratação',
        );
        throw new AppError(
          'unavailable',
          ErrorCodes.BILLING_PROVIDER_UNAVAILABLE,
          'O provedor de pagamento não respondeu. Tente de novo em instantes.',
        );
      }
      const customer = customerId;
      const checkout = created;
      await withTenant(pool, { orgId }, async ({ client }) => {
        await saveProviderCustomer(client, orgId, provider.name, customer);
        await client.query(
          `UPDATE checkout_sessions
              SET provider_checkout_id = $3, url = $4, expires_at = $5, updated_at = $6
            WHERE organization_id = $1 AND id = $2`,
          [orgId, prepared.id, checkout.providerCheckoutId, checkout.url, checkout.expiresAt, now],
        );
      });
    }
    return this.getCheckout(orgId, prepared.id);
  }

  async cancelCheckout(actor: BillingActor, id: string): Promise<Checkout> {
    const { orgId } = actor;
    return this.locked(orgId, async (client, now) => {
      const checkout = isUuid(id) ? await findCheckout(client, orgId, { id }) : null;
      if (!checkout) throw notFound('Contratação não encontrada.');
      if (checkout.status === 'open') {
        const invoice = (await getInvoice(client, orgId, checkout.invoice_id))!;
        await this.closeCheckouts(client, orgId, 'cancelled', now);
        // Desistir de contratar anula a fatura do pedido; a fatura de renovação continua devida.
        if (invoice.period_start === null) await this.voidOpenInvoice(client, orgId, now);
      }
      return this.readCheckout(client, orgId, id);
    });
  }

  /** Cancela no fim do período pago (sem novas faturas) ou na hora (E04-06). Nada é apagado. */
  async cancel(
    actor: BillingActor,
    when: CancelSubscriptionRequest['when'],
    meta: BillingMeta = {},
  ): Promise<void> {
    const cause = this.user(actor, meta);
    await this.locked(actor.orgId, async (client, now) => {
      const sub = await getSubscription(client, actor.orgId);
      if (when === 'now') return this.cancelNow(client, actor.orgId, sub, cause, now);
      if (sub?.status !== 'ACTIVE' || sub.cancel_at_period_end) {
        throw invalidState('Só dá para agendar o cancelamento de uma assinatura ativa.');
      }
      await this.scheduleCancel(client, actor.orgId, sub, cause, now);
    });
  }

  /** Desfaz o cancelamento agendado. Depois do fim, voltar é contratar de novo. */
  async undoCancel(actor: BillingActor, meta: BillingMeta = {}): Promise<void> {
    await this.locked(actor.orgId, async (client, now) => {
      const sub = await getSubscription(client, actor.orgId);
      if (sub?.status !== 'ACTIVE' || !sub.cancel_at_period_end || sub.current_period_end! <= now) {
        throw invalidState('Não há cancelamento agendado para desfazer.');
      }
      await this.write(
        client,
        actor.orgId,
        sub,
        'cancel_undone',
        sub.status,
        this.user(actor, meta),
        {
          cancel_at_period_end: false,
        },
      );
    });
  }

  /**
   * Troca de plano na próxima fatura, sem cálculo proporcional (E04-07: a regra é decisão do
   * responsável). `null` desfaz a troca.
   */
  async changePlan(
    actor: BillingActor,
    priceId: string | null,
    meta: BillingMeta = {},
  ): Promise<void> {
    await this.locked(actor.orgId, async (client, now) => {
      const sub = await getSubscription(client, actor.orgId);
      if (sub?.status !== 'ACTIVE' || sub.cancel_at_period_end) {
        throw invalidState('Só dá para trocar o plano de uma assinatura ativa.');
      }
      const next = priceId === sub.price_id ? null : priceId;
      if (next && !(await getPrice(client, next, now))?.current) throw priceUnavailable();
      if (next === sub.pending_price_id) return;
      await this.write(
        client,
        actor.orgId,
        sub,
        next ? 'plan_change_scheduled' : 'plan_change_undone',
        sub.status,
        this.user(actor, meta),
        { pending_price_id: next },
      );
    });
  }

  /**
   * Encerramento da organização (D-12), na mesma transação: ninguém é cobrado por organização
   * encerrada. Paga em dia: cancela no fim do período, e reabrir dentro do prazo mantém o que já foi
   * pago. Em atraso ou suspensa: cancela já. O teste segue até a data dele.
   */
  async onOrganizationClosing(
    client: Queryable,
    actor: BillingActor,
    meta: BillingMeta = {},
  ): Promise<void> {
    const now = this.deps.clock.now();
    const sub = await getSubscription(client, actor.orgId);
    if (!sub) return;
    const cause = this.user(actor, meta);
    if (sub.status === 'PAST_DUE' || sub.status === 'SUSPENDED') {
      return this.cancelNow(client, actor.orgId, sub, cause, now);
    }
    if (sub.status === 'ACTIVE' && !sub.cancel_at_period_end) {
      return this.scheduleCancel(client, actor.orgId, sub, cause, now);
    }
    await this.voidOpenInvoice(client, actor.orgId, now);
  }

  // --- Tempo e pagamentos (worker) -------------------------------------------

  async dueOrganizations(): Promise<string[]> {
    const { rows } = await this.deps.pool.query<{ organization_id: string }>(
      'SELECT organization_id FROM advisor.organizations_with_due_billing($1)',
      [this.deps.clock.now()],
    );
    return rows.map((r) => r.organization_id);
  }

  /** Executa tudo o que o tempo já venceu. Repetir não muda nada: cada passo parte da situação atual. */
  async advance(orgId: string): Promise<Step['kind'][]> {
    return this.locked(orgId, async (client, now, orgStatus) => {
      const done: Step['kind'][] = [];
      if (orgStatus !== 'active') return done;
      // Cada volta muda a situação; o teto só protege contra um erro de regra virar laço infinito.
      for (let i = 0; i < 10; i += 1) {
        const step = await this.reschedule(client, orgId, now);
        if (!step || step.at > now) break;
        await this.runStep(client, orgId, step, now);
        done.push(step.kind);
      }
      return done;
    });
  }

  /**
   * Aplica um evento de pagamento guardado (E05-05). Tudo numa transação: pagamento, fatura,
   * assinatura, acesso e a marca de processado. O que não bate (valor, fatura anulada ou já paga)
   * não ativa nada e fica em `review` para uma pessoa conferir.
   */
  async processEvent(
    orgId: string,
    eventId: string,
  ): Promise<{ status: 'processed' | 'ignored' | 'review'; reason: string | null } | null> {
    return this.locked(orgId, async (client, now) => {
      const claimed = await claimEvent(client, orgId, eventId);
      if (!claimed) return null;
      const { provider, event } = claimed;
      const checkout = await findCheckout(client, orgId, { id: event.reference });
      const invoice = checkout && (await getInvoice(client, orgId, checkout.invoice_id));
      if (!checkout || !invoice) {
        await finishEvent(client, eventId, 'review', 'unknown_reference', now);
        return { status: 'review' as const, reason: 'unknown_reference' };
      }
      const paymentId = await recordPayment(client, {
        orgId,
        invoiceId: invoice.id,
        provider,
        simulated: checkout.simulated,
        event,
        now,
      });
      let result: { status: 'processed' | 'ignored' | 'review'; reason: string | null } = {
        status: 'processed',
        reason: null,
      };
      switch (event.type) {
        case 'payment.confirmed': {
          const mismatch =
            event.amountCents !== Number(invoice.amount_cents) ||
            event.currency !== invoice.currency;
          if (invoice.status === 'paid' && invoice.paid_by === paymentId) {
            result = { status: 'ignored', reason: 'already_applied' };
          } else if (invoice.status !== 'open') {
            result = { status: 'review', reason: `invoice_${invoice.status}` };
          } else if (mismatch) {
            result = { status: 'review', reason: 'amount_mismatch' };
          } else {
            await this.settle(client, orgId, invoice, paymentId, checkout.simulated, now);
          }
          break;
        }
        case 'payment.expired':
          if (checkout.status === 'open') {
            await this.closeCheckouts(client, orgId, 'expired', now);
            if (invoice.period_start === null) await this.voidOpenInvoice(client, orgId, now);
          }
          break;
        // Devolução e contestação: o efeito na assinatura é decisão do responsável (P-50).
        case 'payment.refunded':
        case 'payment.charged_back':
          result = { status: 'review', reason: event.type };
          break;
        // Recusa ou pendência não mexe na assinatura: quem marca o atraso é o vencimento da fatura.
        case 'payment.failed':
        case 'payment.pending':
          break;
      }
      await finishEvent(client, eventId, result.status, result.reason, now);
      if (result.status === 'review') {
        await recordAudit(client, {
          organizationId: orgId,
          actorType: 'provider',
          action: 'billing.payment_review',
          targetType: 'invoice',
          targetId: invoice.id,
          metadata: { provider, reason: result.reason },
        });
      }
      return result;
    });
  }

  // --- Passos internos ---------------------------------------------------------

  private async runStep(client: Queryable, orgId: string, step: Step, now: Date): Promise<void> {
    const sub = (await getSubscription(client, orgId))!;
    switch (step.kind) {
      case 'trial_notice':
        await client.query(
          'UPDATE subscriptions SET trial_notice_days = $2, updated_at = $3 WHERE organization_id = $1',
          [orgId, step.days, now],
        );
        return this.notice(client, orgId, 'trial_ending', `${step.days}`, sub, sub.trial_ends_at);
      case 'trial_end':
        await this.move(client, orgId, sub, 'trial_ended', SYSTEM, { ended_at: step.at });
        return this.notice(client, orgId, 'trial_ended', sub.id, sub, step.at);
      case 'period_end':
        await this.move(client, orgId, sub, 'period_ended', SYSTEM, {
          ended_at: step.at,
          cancel_at_period_end: false,
        });
        return this.notice(client, orgId, 'cancelled', step.at.toISOString(), sub, step.at);
      case 'issue_invoice': {
        const price = (await getPrice(client, sub.pending_price_id ?? sub.price_id!, now))!;
        const start = sub.current_period_end!;
        const id = await this.insertInvoice(client, orgId, sub.id, price, {
          start,
          end: addInterval(start, price.interval, sub.anchor_day!),
          dueAt: start,
          simulated: sub.simulated,
          now,
        });
        // Emitida já vencida (sem antecedência): só o aviso de atraso, no passo seguinte.
        if (start > now) await this.notice(client, orgId, 'invoice_open', id, sub, start);
        return;
      }
      case 'overdue': {
        // A tolerância conta de quando a plataforma avisou, não de um vencimento que passou com o
        // worker parado.
        await this.move(client, orgId, sub, 'payment_overdue', SYSTEM, { past_due_at: now });
        const invoice = (await openInvoice(client, orgId))!;
        return this.notice(client, orgId, 'past_due', invoice.id, sub, invoice.due_at);
      }
      case 'suspend':
        await this.move(client, orgId, sub, 'grace_ended', SYSTEM, {});
        return this.notice(client, orgId, 'suspended', sub.past_due_at!.toISOString(), sub, null);
    }
  }

  /** Fatura paga: assinatura ativa no plano da fatura. Serve à contratação, à renovação e à volta. */
  private async settle(
    client: Queryable,
    orgId: string,
    invoice: InvoiceRow,
    paymentId: string,
    simulated: boolean,
    now: Date,
  ): Promise<void> {
    const sub = (await getSubscription(client, orgId))!;
    const price = (await getPrice(client, invoice.price_id, now))!;
    // Ciclo novo a partir de hoje na contratação e na volta de uma suspensão: ninguém paga por um
    // período sem acesso, nem recebe em seguida a fatura de um mês que já passou (P-48).
    const fresh =
      invoice.period_start === null || sub.status === 'SUSPENDED' || invoice.period_end! <= now;
    const start = fresh ? now : invoice.period_start!;
    const anchor = fresh ? now.getUTCDate() : sub.anchor_day!;
    const end = addInterval(start, price.interval, anchor);
    await client.query(
      `UPDATE invoices SET status = 'paid', paid_at = $3, paid_by = $4, period_start = $5,
              period_end = $6, simulated = $7, updated_at = $3
        WHERE organization_id = $1 AND id = $2`,
      [orgId, invoice.id, now, paymentId, start, end, simulated],
    );
    await this.closeCheckouts(client, orgId, 'completed', now);
    await this.move(
      client,
      orgId,
      sub,
      'payment_confirmed',
      { type: 'provider' },
      {
        plan_version_id: price.plan_version_id,
        price_id: price.id,
        pending_price_id: sub.pending_price_id === price.id ? null : sub.pending_price_id,
        current_period_start: start,
        current_period_end: end,
        anchor_day: anchor,
        cancel_at_period_end: false,
        past_due_at: null,
        ended_at: null,
        simulated,
      },
    );
    await this.notice(client, orgId, 'payment_confirmed', invoice.id, { ...sub, simulated }, end);
  }

  private async openContract(
    client: Queryable,
    actor: BillingActor,
    priceId: string,
    meta: BillingMeta,
  ): Promise<InvoiceRow> {
    const { orgId } = actor;
    const now = this.deps.clock.now();
    const price = await getPrice(client, priceId, now);
    if (!price?.current) throw priceUnavailable();
    let sub = await getSubscription(client, orgId);
    if (sub && ['ACTIVE', 'PAST_DUE', 'SUSPENDED'].includes(sub.status)) {
      throw invalidState(
        sub.status === 'ACTIVE'
          ? 'Já existe uma assinatura ativa. Use a troca de plano.'
          : 'Há uma fatura em aberto. Pague a fatura para regularizar a assinatura.',
      );
    }
    await this.voidOpenInvoice(client, orgId, now);
    if (!sub) {
      await this.move(client, orgId, null, 'contract_started', this.user(actor, meta), {});
      sub = (await getSubscription(client, orgId))!;
    }
    const id = await this.insertInvoice(client, orgId, sub.id, price, {
      start: null,
      end: null,
      dueAt: now,
      simulated: false,
      now,
    });
    return (await getInvoice(client, orgId, id))!;
  }

  private async payableInvoice(
    client: Queryable,
    orgId: string,
    invoiceId: string,
  ): Promise<InvoiceRow> {
    const invoice = await getInvoice(client, orgId, invoiceId);
    if (!invoice) throw notFound('Fatura não encontrada.');
    if (invoice.status !== 'open') throw invalidState('Esta fatura não está em aberto.');
    await this.closeCheckouts(client, orgId, 'cancelled', this.deps.clock.now());
    return invoice;
  }

  private async insertInvoice(
    client: Queryable,
    orgId: string,
    subscriptionId: string,
    price: PriceRow,
    v: { start: Date | null; end: Date | null; dueAt: Date; simulated: boolean; now: Date },
  ): Promise<string> {
    const id = newId();
    await client.query(
      `INSERT INTO invoices
         (id, organization_id, subscription_id, price_id, description, amount_cents, currency,
          period_start, period_end, due_at, simulated, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
      [
        id,
        orgId,
        subscriptionId,
        price.id,
        `${price.plan_name}, plano ${INTERVAL_LABEL[price.interval]}`,
        price.amount_cents,
        price.currency,
        v.start,
        v.end,
        v.dueAt,
        v.simulated,
        v.now,
      ],
    );
    return id;
  }

  private async cancelNow(
    client: Queryable,
    orgId: string,
    sub: SubscriptionRow | null,
    cause: Cause,
    now: Date,
  ): Promise<void> {
    // Confere a passagem antes de mexer na fatura.
    transition(sub?.status ?? null, 'cancelled', cause.type);
    await this.voidOpenInvoice(client, orgId, now);
    await this.move(client, orgId, sub, 'cancelled', cause, {
      ended_at: now,
      cancel_at_period_end: false,
      pending_price_id: null,
    });
    await this.notice(client, orgId, 'cancelled', now.toISOString(), sub!, now);
  }

  private async scheduleCancel(
    client: Queryable,
    orgId: string,
    sub: SubscriptionRow,
    cause: Cause,
    now: Date,
  ): Promise<void> {
    await this.voidOpenInvoice(client, orgId, now);
    await this.write(client, orgId, sub, 'cancel_scheduled', sub.status, cause, {
      cancel_at_period_end: true,
      pending_price_id: null,
    });
  }

  private async voidOpenInvoice(client: Queryable, orgId: string, now: Date): Promise<void> {
    await this.closeCheckouts(client, orgId, 'cancelled', now);
    await client.query(
      `UPDATE invoices SET status = 'void', updated_at = $2
        WHERE organization_id = $1 AND status = 'open'`,
      [orgId, now],
    );
  }

  private async closeCheckouts(
    client: Queryable,
    orgId: string,
    status: 'completed' | 'expired' | 'cancelled',
    now: Date,
  ): Promise<void> {
    await client.query(
      `UPDATE checkout_sessions SET status = $2, updated_at = $3
        WHERE organization_id = $1 AND status = 'open'`,
      [orgId, status, now],
    );
  }

  /** Passagem de estado: só pela tabela `TRANSITIONS`. */
  private move(
    client: Queryable,
    orgId: string,
    sub: SubscriptionRow | null,
    event: SubscriptionEvent,
    cause: Cause,
    patch: Patch,
  ): Promise<void> {
    const to = transition(sub?.status ?? null, event, cause.type);
    return this.write(client, orgId, sub, event, to, cause, patch);
  }

  /** Grava a assinatura, o histórico e a auditoria, reagenda e avisa quem depende (acesso). */
  private async write(
    client: Queryable,
    orgId: string,
    sub: SubscriptionRow | null,
    event: string,
    to: SubscriptionStatus,
    cause: Cause,
    patch: Patch,
  ): Promise<void> {
    const now = this.deps.clock.now();
    const id = sub?.id ?? newId();
    const next = { ...sub, ...patch };
    const values = [
      to,
      next.plan_version_id ?? null,
      next.price_id ?? null,
      next.pending_price_id ?? null,
      next.trial_ends_at ?? null,
      next.current_period_start ?? null,
      next.current_period_end ?? null,
      next.anchor_day ?? null,
      next.cancel_at_period_end ?? false,
      next.past_due_at ?? null,
      next.ended_at ?? null,
      next.simulated ?? false,
      now,
    ];
    if (sub) {
      await client.query(
        `UPDATE subscriptions
            SET status = $2, plan_version_id = $3, price_id = $4, pending_price_id = $5,
                trial_ends_at = $6, current_period_start = $7, current_period_end = $8,
                anchor_day = $9, cancel_at_period_end = $10, past_due_at = $11, ended_at = $12,
                simulated = $13, updated_at = $14
          WHERE organization_id = $1`,
        [orgId, ...values],
      );
    } else {
      await client.query(
        `INSERT INTO subscriptions
           (id, organization_id, status, plan_version_id, price_id, pending_price_id, trial_ends_at,
            current_period_start, current_period_end, anchor_day, cancel_at_period_end, past_due_at,
            ended_at, simulated, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)`,
        [id, orgId, ...values],
      );
    }
    await client.query(
      `INSERT INTO subscription_history
         (id, organization_id, subscription_id, event, from_status, to_status, actor_type, actor_id,
          plan_version_id, price_id, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        newId(),
        orgId,
        id,
        event,
        sub?.status ?? null,
        to,
        cause.type,
        cause.id ?? null,
        next.plan_version_id ?? null,
        next.price_id ?? null,
        now,
      ],
    );
    await recordAudit(client, {
      organizationId: orgId,
      actorType: cause.type,
      actorId: cause.id ?? null,
      action: `subscription.${event}`,
      targetType: 'subscription',
      targetId: id,
      requestId: cause.requestId ?? null,
      ip: cause.ip ?? null,
      metadata: { from: sub?.status ?? null, to },
    });
    await this.reschedule(client, orgId, now);
    await this.deps.onChanged(client, orgId, now);
  }

  private async reschedule(client: Queryable, orgId: string, now: Date): Promise<Step | null> {
    const sub = (await getSubscription(client, orgId))!;
    const version = sub.plan_version_id ? await getVersion(client, sub.plan_version_id) : null;
    const invoice = await openInvoice(client, orgId);
    const step = nextStep(
      {
        status: sub.status,
        createdAt: sub.created_at,
        trialEndsAt: sub.trial_ends_at,
        trialNoticeDays: sub.trial_notice_days,
        currentPeriodEnd: sub.current_period_end,
        cancelAtPeriodEnd: sub.cancel_at_period_end,
        pastDueAt: sub.past_due_at,
        graceDays: version?.grace_days ?? null,
        invoiceLeadDays: version?.invoice_lead_days ?? 0,
        openInvoiceDueAt: invoice?.due_at ?? null,
      },
      now,
    );
    await client.query('UPDATE subscriptions SET next_action_at = $2 WHERE organization_id = $1', [
      orgId,
      step?.at ?? null,
    ]);
    return step;
  }

  private async notice(
    client: Queryable,
    orgId: string,
    kind: NoticeKind,
    key: string,
    sub: SubscriptionRow,
    date: Date | null,
  ): Promise<void> {
    await client.query(
      `INSERT INTO billing_notices (id, organization_id, kind, dedup_key, data, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (organization_id, dedup_key) DO NOTHING`,
      [
        newId(),
        orgId,
        kind,
        `${kind}:${key}`,
        { date: date?.toISOString() ?? null, simulated: sub.simulated },
        this.deps.clock.now(),
      ],
    );
  }

  private async readCheckout(client: Queryable, orgId: string, id: string): Promise<Checkout> {
    const row = isUuid(id) ? await findCheckout(client, orgId, { id }) : null;
    if (!row) throw notFound('Contratação não encontrada.');
    const invoice = (await getInvoice(client, orgId, row.invoice_id))!;
    return toCheckout(row, invoice, this.deps.clock.now());
  }

  private user(actor: BillingActor, meta: BillingMeta): Cause {
    return { type: 'user', id: actor.userId, ...meta };
  }

  private screenUrl(orgId: string): string {
    return billingScreenUrl(this.deps.appUrl, orgId);
  }

  private async lock(client: Queryable, orgId: string): Promise<string> {
    const { rows } = await client.query<{ status: string }>(
      'SELECT status FROM organizations WHERE id = $1 FOR UPDATE',
      [orgId],
    );
    if (!rows[0]) throw notFound('Organização não encontrada.');
    return rows[0].status;
  }

  private locked<T>(
    orgId: string,
    fn: (client: Queryable, now: Date, orgStatus: string) => Promise<T>,
  ): Promise<T> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const status = await this.lock(client, orgId);
      return fn(client, this.deps.clock.now(), status);
    });
  }
}

export function billingScreenUrl(appUrl: string, orgId: string): string {
  return `${appUrl.replace(/\/+$/, '')}/orgs/${orgId}/configuracoes/assinatura`;
}

/** O contrato que vale agora, para os entitlements (que leem o billing e nunca o alteram). */
export async function contractTerms(client: Queryable, orgId: string) {
  const sub = await getSubscription(client, orgId);
  if (!sub?.plan_version_id) return null;
  const { name } = await getVersion(client, sub.plan_version_id);
  const { features, limits } = await versionTerms(client, [sub.plan_version_id]);
  return {
    access: accessOf(sub.status),
    planVersionId: sub.plan_version_id,
    name,
    features: features.get(sub.plan_version_id) ?? {},
    limits: limits.get(sub.plan_version_id) ?? {},
  };
}
