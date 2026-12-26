// Ciclo comercial inteiro com PostgreSQL real, RLS ligada e o provedor de simulação.
import { FakePaymentProvider, type PaymentEvent, storePaymentEvent } from '@advisor/payments';
import { FixedClock, newId } from '@advisor/core';
import { runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import type { EmailJob } from '@advisor/contracts';
import { FEATURE_KEYS, LIMIT_KEYS } from '@advisor/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BillingNoticeDispatcher,
  BillingService,
  currentPlans,
  importCatalog,
  processDueEvents,
} from './index';

const { migrator, app } = testPools();
const plans = watchPlans(app);
const DAY = 86_400_000;
const T0 = new Date('2027-01-31T12:00:00Z');
const clock = new FixedClock(T0);
const provider = new FakePaymentProvider('segredo-de-teste', clock);
const logged: unknown[] = [];
const logger = {
  info: () => undefined,
  warn: (...a: unknown[]) => logged.push(a),
  error: (...a: unknown[]) => logged.push(a),
} as never;
const changed: string[] = [];
const billing = new BillingService({
  pool: plans.pool,
  clock,
  logger,
  provider,
  appUrl: 'https://app.exemplo.test',
  onChanged: async (_client, orgId) => void changed.push(orgId),
});

const features = (on: boolean) => Object.fromEntries(FEATURE_KEYS.map((k) => [k, on]));
const limits = (n: number | null) => Object.fromEntries(LIMIT_KEYS.map((k) => [k, n]));
// Valores fictícios, só para o teste.
const catalog = (version = 1, amountCents = 1000) => ({
  plans: [
    {
      code: 'teste',
      name: 'Teste',
      version: 1,
      trialDays: 10,
      features: features(true),
      limits: limits(5),
    },
    {
      code: 'basico',
      name: 'Básico',
      version,
      graceDays: 5,
      invoiceLeadDays: 3,
      features: features(true),
      limits: limits(10),
      prices: [{ interval: 'month', amountCents, currency: 'BRL' }],
    },
    {
      code: 'maior',
      name: 'Maior',
      version: 1,
      graceDays: 5,
      features: features(true),
      limits: limits(null),
      prices: [{ interval: 'month', amountCents: 5000, currency: 'BRL' }],
    },
  ],
});

let seq = 0;
async function newOrg() {
  const orgId = newId();
  const userId = newId();
  const n = ++seq;
  await app.query(
    `INSERT INTO users (id, email, name, password_hash, email_verified_at) VALUES ($1, $2, 'Dono', 'x', now())`,
    [userId, `dono${n}@exemplo.test`],
  );
  await withTenant(app, { orgId, userId }, async ({ client }) => {
    await client.query(
      'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, `Org ${n}`, `org-${n}`, userId],
    );
    await client.query(
      `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
      [newId(), orgId, userId],
    );
  });
  return { orgId, userId };
}
type Actor = Awaited<ReturnType<typeof newOrg>>;

const priceOf = async (code: string) =>
  (await billing.plans()).find((p) => p.code === code)!.prices[0]!.id;
const key = () => newId();
const at = (days: number) => clock.set(new Date(T0.getTime() + days * DAY));
const status = async (a: Actor) => (await billing.overview(a.orgId)).subscription?.status ?? null;

/** O que o webhook faz: guarda o evento; o worker processa depois. */
async function pay(
  checkout: { id: string; amountCents: number; currency: string },
  over: Partial<PaymentEvent> = {},
) {
  const event: PaymentEvent = {
    eventId: newId(),
    type: 'payment.confirmed',
    reference: checkout.id,
    paymentId: `pag_${checkout.id}`,
    method: 'pix',
    amountCents: checkout.amountCents,
    currency: checkout.currency,
    ...over,
  };
  const { body, headers } = provider.sign(event);
  const stored = await storePaymentEvent(app, clock, 'fake', provider.verifyWebhook(body, headers));
  await processDueEvents({ pool: app, clock, logger, billing });
  return { event, stored };
}
async function contract(a: Actor, code = 'basico') {
  const checkout = await billing.startCheckout(a, { priceId: await priceOf(code) }, key());
  await pay(checkout);
  return checkout;
}
async function eventRows(a: Actor) {
  return withTenant(app, { orgId: a.orgId }, async ({ client }) => {
    const { rows } = await client.query<{ status: string; reason: string | null }>(
      'SELECT status, reason FROM billing_events WHERE organization_id = $1 ORDER BY id',
      [a.orgId],
    );
    return rows;
  });
}
async function history(a: Actor) {
  return withTenant(app, { orgId: a.orgId }, async ({ client }) => {
    const { rows } = await client.query<{ event: string }>(
      'SELECT event FROM subscription_history WHERE organization_id = $1 ORDER BY id',
      [a.orgId],
    );
    return rows.map((r) => r.event);
  });
}

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  await importCatalog(migrator, catalog(), T0);
});
afterAll(async () => {
  await app.end();
  await migrator.end();
});

describe('catálogo', () => {
  it('publica uma vez, ignora repetição e não deixa mudar versão publicada', async () => {
    expect(await importCatalog(migrator, catalog(), T0)).toEqual({
      published: [],
      skipped: ['teste v1', 'basico v1', 'maior v1'],
    });
    expect((await billing.plans()).map((p) => p.code)).toEqual(['basico', 'maior']);
    await expect(
      migrator.query('UPDATE advisor.plan_prices SET amount_cents = 1'),
    ).rejects.toMatchObject({ code: '23000' });
    await expect(
      migrator.query(`UPDATE advisor.plan_versions SET grace_days = 90 WHERE status = 'published'`),
    ).rejects.toMatchObject({ code: '23000' });
    await expect(app.query('UPDATE advisor.plans SET name = name')).rejects.toMatchObject({
      code: '42501',
    });
  });
});

describe('teste gratuito', () => {
  it('começa com a organização, avisa, expira e volta ao pagar', async () => {
    at(0);
    const a = await newOrg();
    await withTenant(app, a, ({ client }) => billing.startTrial(client, a));
    expect(await status(a)).toBe('TRIALING');
    // Um teste por organização, para sempre.
    await expect(
      withTenant(app, a, ({ client }) => billing.startTrial(client, a)),
    ).rejects.toMatchObject({ code: 'BILLING_STATE_INVALID' });

    at(7);
    expect(await billing.dueOrganizations()).toContain(a.orgId);
    expect(await billing.advance(a.orgId)).toEqual(['trial_notice']);
    expect(await billing.advance(a.orgId)).toEqual([]);
    at(9);
    expect(await billing.advance(a.orgId)).toEqual(['trial_notice']);
    at(10);
    expect(await billing.advance(a.orgId)).toEqual(['trial_end']);
    expect(await billing.access(a.orgId)).toMatchObject({ access: 'read_only', status: 'EXPIRED' });

    await contract(a);
    expect(await billing.access(a.orgId)).toMatchObject({ access: 'full', status: 'ACTIVE' });
    expect(await history(a)).toEqual(['trial_started', 'trial_ended', 'payment_confirmed']);
    expect(changed.filter((o) => o === a.orgId)).toHaveLength(3);
  });
});

describe('contratação', () => {
  it('piloto que desiste de contratar continua piloto', async () => {
    const a = await newOrg();
    const c = await billing.startCheckout(a, { priceId: await priceOf('basico') }, key());
    expect(await billing.access(a.orgId)).toMatchObject({ access: 'pilot', status: 'PENDING' });
    expect((await billing.cancelCheckout(a, c.id)).status).toBe('cancelled');
    expect((await billing.overview(a.orgId)).openInvoice).toBeNull();
    // Pagamento que chega depois da desistência não ativa nada: vai para conferência.
    await pay(c);
    expect(await status(a)).toBe('PENDING');
    expect(await eventRows(a)).toEqual([{ status: 'review', reason: 'invoice_void' }]);
  });

  it('mesma chave devolve a mesma contratação; outro pedido com ela é recusado', async () => {
    const a = await newOrg();
    const k = key();
    const priceId = await priceOf('basico');
    const first = await billing.startCheckout(a, { priceId }, k);
    expect((await billing.startCheckout(a, { priceId }, k)).id).toBe(first.id);
    await expect(
      billing.startCheckout(a, { priceId: await priceOf('maior') }, k),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_INVALID' });
    expect(await billing.invoices(a.orgId)).toHaveLength(1);
  });

  it('provedor fora do ar: repetir com a mesma chave continua o pedido', async () => {
    const a = await newOrg();
    const k = key();
    const priceId = await priceOf('basico');
    const real = provider.createCheckout.bind(provider);
    provider.createCheckout = async () => {
      throw new Error('fora do ar');
    };
    try {
      await expect(billing.startCheckout(a, { priceId }, k)).rejects.toMatchObject({
        code: 'BILLING_PROVIDER_UNAVAILABLE',
      });
    } finally {
      provider.createCheckout = real;
    }
    const c = await billing.startCheckout(a, { priceId }, k);
    expect(c).toMatchObject({ status: 'open', simulated: true });
    expect(await billing.invoices(a.orgId)).toHaveLength(1);
  });

  it('evento repetido não cobra nem ativa duas vezes; segundo pagamento vai para conferência', async () => {
    const a = await newOrg();
    const c = await billing.startCheckout(a, { priceId: await priceOf('basico') }, key());
    const { event, stored } = await pay(c);
    expect(stored).toBe('stored');
    expect((await pay(c, event)).stored).toBe('duplicate');
    await pay(c); // outro evento do mesmo pagamento
    await pay(c, { paymentId: 'outro-pagamento-' + c.id });
    expect(await eventRows(a)).toEqual([
      { status: 'processed', reason: null },
      { status: 'ignored', reason: 'already_applied' },
      { status: 'review', reason: 'invoice_paid' },
    ]);
    expect((await history(a)).filter((e) => e === 'payment_confirmed')).toHaveLength(1);
  });

  it('valor diferente do pedido não ativa', async () => {
    const a = await newOrg();
    const c = await billing.startCheckout(a, { priceId: await priceOf('basico') }, key());
    await pay(c, { amountCents: 1 });
    expect(await status(a)).toBe('PENDING');
    expect(await eventRows(a)).toEqual([{ status: 'review', reason: 'amount_mismatch' }]);
  });

  it('pagamento recusado permite tentar de novo; expirado encerra o pedido', async () => {
    const a = await newOrg();
    const c = await billing.startCheckout(a, { priceId: await priceOf('basico') }, key());
    await pay(c, { type: 'payment.failed', paymentId: 'f1-' + c.id });
    expect((await billing.getCheckout(a.orgId, c.id)).status).toBe('open');
    await pay(c, { type: 'payment.expired', paymentId: 'f2-' + c.id });
    expect((await billing.getCheckout(a.orgId, c.id)).status).toBe('expired');
    expect((await billing.overview(a.orgId)).openInvoice).toBeNull();
  });

  it('devolução é registrada para conferência, sem mudar a assinatura', async () => {
    const a = await newOrg();
    const c = await contract(a);
    await pay(c, { type: 'payment.refunded' });
    expect(await status(a)).toBe('ACTIVE');
    expect((await eventRows(a)).at(-1)).toEqual({ status: 'review', reason: 'payment.refunded' });
  });
});

describe('renovação, atraso e volta', () => {
  it('renova mantendo o dia, atrasa, suspende e recomeça o ciclo ao pagar', async () => {
    at(0); // 31/jan
    const a = await newOrg();
    await contract(a);
    let o = await billing.overview(a.orgId);
    expect(o.subscription).toMatchObject({
      currentPeriodEnd: '2027-02-28T12:00:00.000Z',
      simulated: true,
    });

    at(25); // 25/fev: 3 dias antes
    expect(await billing.advance(a.orgId)).toEqual(['issue_invoice']);
    expect(await billing.advance(a.orgId)).toEqual([]);
    o = await billing.overview(a.orgId);
    expect(o.openInvoice).toMatchObject({ dueAt: '2027-02-28T12:00:00.000Z', status: 'open' });
    await pay(await billing.startCheckout(a, { invoiceId: o.openInvoice!.id }, key()));
    o = await billing.overview(a.orgId);
    expect(o.subscription!.currentPeriodEnd).toBe('2027-03-31T12:00:00.000Z');

    // Worker parado até depois do vencimento: emite e marca atraso, sem suspender no mesmo passo.
    at(60); // 1/abr
    expect(await billing.advance(a.orgId)).toEqual(['issue_invoice', 'overdue']);
    o = await billing.overview(a.orgId);
    expect(o).toMatchObject({ access: 'full', subscription: { status: 'PAST_DUE' } });
    expect(o.subscription!.suspendsAt).toBe(new Date(T0.getTime() + 65 * DAY).toISOString());
    at(65);
    expect(await billing.advance(a.orgId)).toEqual(['suspend']);
    expect(await billing.access(a.orgId)).toMatchObject({ access: 'read_only' });
    // Suspensa não contrata outro plano: paga a fatura.
    await expect(
      billing.startCheckout(a, { priceId: await priceOf('maior') }, key()),
    ).rejects.toMatchObject({ code: 'BILLING_STATE_INVALID' });

    at(75); // 16/abr
    await pay(await billing.startCheckout(a, { invoiceId: o.openInvoice!.id }, key()));
    o = await billing.overview(a.orgId);
    expect(o.access).toBe('full');
    expect(o.subscription).toMatchObject({
      status: 'ACTIVE',
      currentPeriodEnd: '2027-05-16T12:00:00.000Z',
    });
  });

  it('preço novo não muda contrato antigo; a troca de plano entra na próxima fatura', async () => {
    at(0);
    const a = await newOrg();
    await contract(a);
    const old = await priceOf('basico');
    await importCatalog(migrator, catalog(2, 9900), T0);
    expect(await priceOf('basico')).not.toBe(old);
    const b = await newOrg();
    await expect(billing.startCheckout(b, { priceId: old }, key())).rejects.toMatchObject({
      code: 'BILLING_PRICE_UNAVAILABLE',
    });
    at(25);
    await billing.advance(a.orgId);
    let inv = (await billing.overview(a.orgId)).openInvoice!;
    expect(inv.amountCents).toBe(1000);
    await pay(await billing.startCheckout(a, { invoiceId: inv.id }, key()));

    await billing.changePlan(a, await priceOf('maior'));
    expect((await billing.overview(a.orgId)).subscription).toMatchObject({
      plan: { name: 'Básico' },
      pendingPlan: { name: 'Maior' },
    });
    at(59);
    await billing.advance(a.orgId);
    inv = (await billing.overview(a.orgId)).openInvoice!;
    expect(inv.amountCents).toBe(5000);
    await pay(await billing.startCheckout(a, { invoiceId: inv.id }, key()));
    expect((await billing.overview(a.orgId)).subscription).toMatchObject({
      plan: { name: 'Maior' },
      pendingPlan: null,
    });
  });
});

describe('cancelamento e encerramento', () => {
  it('no fim do período: segue ativa, dá para desfazer, e termina sem nova fatura', async () => {
    at(0);
    const a = await newOrg();
    await contract(a);
    await billing.cancel(a, 'period_end');
    await billing.undoCancel(a);
    await billing.cancel(a, 'period_end');
    expect(await billing.access(a.orgId)).toMatchObject({
      access: 'full',
      endsAt: '2027-02-28T12:00:00.000Z',
    });
    at(28);
    expect(await billing.advance(a.orgId)).toEqual(['period_end']);
    expect(await status(a)).toBe('CANCELLED');
    await expect(billing.undoCancel(a)).rejects.toMatchObject({ code: 'BILLING_STATE_INVALID' });
    await contract(a);
    expect(await status(a)).toBe('ACTIVE');
  });

  it('na hora: anula a fatura em aberto', async () => {
    at(0);
    const a = await newOrg();
    await contract(a);
    at(26);
    await billing.advance(a.orgId);
    await billing.cancel(a, 'now');
    const o = await billing.overview(a.orgId);
    expect(o).toMatchObject({ access: 'read_only', openInvoice: null });
    expect((await billing.invoices(a.orgId)).map((i) => i.status).sort()).toEqual(['paid', 'void']);
  });

  it('organização encerrada não é mais cobrada nem processada', async () => {
    at(0);
    const a = await newOrg();
    await contract(a);
    await withTenant(app, a, async ({ client }) => {
      await billing.onOrganizationClosing(client, a);
      await client.query(
        `UPDATE organizations SET status = 'closed', closed_at = now(), purge_after = now() + interval '30 days' WHERE id = $1`,
        [a.orgId],
      );
    });
    expect((await billing.overview(a.orgId)).subscription).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
    });
    at(40);
    expect(await billing.dueOrganizations()).not.toContain(a.orgId);
    expect(await billing.advance(a.orgId)).toEqual([]);
  });
});

describe('avisos', () => {
  it('saem uma vez, para proprietários, dizendo que é simulação', async () => {
    at(0);
    const a = await newOrg();
    await contract(a);
    const sent: { job: EmailJob; jobId: string }[] = [];
    const dispatcher = new BillingNoticeDispatcher({
      pool: app,
      clock,
      logger,
      appUrl: 'https://app.exemplo.test/',
      enqueue: async (job, jobId) => void sent.push({ job, jobId }),
    });
    await dispatcher.runOnce();
    const mine = sent.filter((s) => s.job.orgId === a.orgId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.job).toMatchObject({
      template: 'billing_notice',
      data: {
        kind: 'payment_confirmed',
        simulated: 'true',
        billingUrl: `https://app.exemplo.test/orgs/${a.orgId}/configuracoes/assinatura`,
      },
    });
    sent.length = 0;
    await dispatcher.runOnce();
    expect(sent).toEqual([]);
  });
});

describe('isolamento entre organizações', () => {
  it('uma organização não vê nem paga nada da outra', async () => {
    at(0);
    const a = await newOrg();
    const b = await newOrg();
    const c = await contract(a);
    const [invoice] = await billing.invoices(a.orgId);
    expect(await billing.invoices(b.orgId)).toEqual([]);
    await expect(billing.getCheckout(b.orgId, c.id)).rejects.toMatchObject({ kind: 'not_found' });
    await expect(billing.startCheckout(b, { invoiceId: invoice!.id }, key())).rejects.toMatchObject(
      { kind: 'not_found' },
    );
    for (const t of [
      'subscriptions',
      'subscription_history',
      'invoices',
      'checkout_sessions',
      'billing_notices',
      'provider_customers',
      'billing_events',
      'payments',
    ]) {
      const count = (orgId?: string) =>
        withTenant(app, orgId ? { orgId } : {}, async ({ client }) => {
          const { rows } = await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
          return Number(rows[0]!.n);
        });
      expect([t, (await count(a.orgId)) > 0]).toEqual([t, true]);
      expect([t, await count(b.orgId), await count()]).toEqual([t, 0, 0]);
    }
  });

  it('evento com referência desconhecida fica guardado sem organização', async () => {
    const r = await storePaymentEvent(app, clock, 'fake', {
      eventId: newId(),
      type: 'payment.confirmed',
      reference: newId(),
      paymentId: 'p',
      method: null,
      amountCents: 1,
      currency: 'BRL',
    });
    expect(r).toBe('unmatched');
  });
});

it('toda consulta usa índice', async () => {
  expect(plans.seen()).toBeGreaterThan(10);
  const catalogTables = /^(plans|plan_versions|plan_prices|plan_features|plan_limits) \(/;
  expect((await plans.unindexed()).filter((p) => !catalogTables.test(p))).toEqual([]);
  expect(await withTenant(app, {}, ({ client }) => currentPlans(client, T0))).toHaveLength(2);
});
