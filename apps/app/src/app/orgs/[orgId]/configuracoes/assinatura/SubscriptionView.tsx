'use client';

import type {
  BillingOverview,
  CancelSubscriptionRequest,
  Checkout,
  Invoice,
  Plan,
  SimulatePaymentRequest,
  StartCheckoutRequest,
} from '@advisor/contracts';
import { useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { Notice } from '@/components/ui';
import {
  formatDate,
  formatMoney,
  INTERVAL_LABELS,
  INVOICE_LABELS,
  planAction,
  planLines,
  situationText,
  STATUS_LABELS,
  statusTone,
} from '@/lib/billing';

export interface SubscriptionViewProps {
  overview: BillingOverview;
  plans: Plan[];
  invoices: Invoice[];
  busy: boolean;
  waiting: boolean;
  onCheckout: (body: StartCheckoutRequest) => void;
  onSimulate: (checkoutId: string, outcome: SimulatePaymentRequest['outcome']) => void;
  onCancelCheckout: (checkoutId: string) => void;
  onChangePlan: (priceId: string | null) => void;
  onCancel: (when: CancelSubscriptionRequest['when']) => void;
  onUndoCancel: () => void;
}

export function SubscriptionView(p: SubscriptionViewProps) {
  const { overview: o } = p;
  const sub = o.subscription;
  const simulated =
    o.checkout.simulated || Boolean(sub?.simulated) || p.invoices.some((i) => i.simulated);
  // Contratação vencida pelo relógio: a pessoa começa de novo.
  const checkout = o.openCheckout?.status === 'open' ? o.openCheckout : null;
  // Fatura do pedido de contratação é paga pelo próprio pedido, não por aqui.
  const payable = !checkout && o.openInvoice?.periodStart ? o.openInvoice : null;

  return (
    <>
      {simulated && (
        <Notice kind="warning">
          <strong>Simulação: nenhuma cobrança é feita.</strong> Planos, faturas e pagamentos desta
          tela servem só para testar o caminho. Nenhum valor é real.
        </Notice>
      )}

      <section className="panel" aria-labelledby="situacao">
        <div className="billing-head">
          <h2 id="situacao">{sub?.plan?.name ?? 'Piloto'}</h2>
          <span className={`status-chip billing-chip-${statusTone(sub?.status ?? null)}`}>
            <span className="visually-hidden">Situação: </span>
            {sub ? STATUS_LABELS[sub.status] : 'Piloto'}
          </span>
        </div>
        <p>{situationText(o)}</p>
        {sub?.plan?.price && (
          <dl className="facts">
            <div>
              <dt>Valor</dt>
              <dd>
                {formatMoney(sub.plan.price.amountCents, sub.plan.price.currency)}{' '}
                {INTERVAL_LABELS[sub.plan.price.interval]}
              </dd>
            </div>
            {sub.pendingPlan?.price && (
              <div>
                <dt>Na próxima fatura</dt>
                <dd>
                  {sub.pendingPlan.name},{' '}
                  {formatMoney(sub.pendingPlan.price.amountCents, sub.pendingPlan.price.currency)}{' '}
                  {INTERVAL_LABELS[sub.pendingPlan.price.interval]}
                </dd>
              </div>
            )}
          </dl>
        )}
        {sub && (sub.pendingPlan || (sub.status === 'ACTIVE' && sub.cancelAtPeriodEnd)) && (
          <div className="actions-row">
            {sub.pendingPlan && (
              <button
                type="button"
                className="secondary"
                disabled={p.busy}
                onClick={() => p.onChangePlan(null)}
              >
                Desfazer troca de plano
              </button>
            )}
            {sub.cancelAtPeriodEnd && (
              <button type="button" disabled={p.busy} onClick={p.onUndoCancel}>
                Manter a assinatura
              </button>
            )}
          </div>
        )}
      </section>

      {checkout && <OpenCheckout {...p} checkout={checkout} />}

      {payable && (
        <section className="panel panel-accent" aria-labelledby="fatura">
          <h2 id="fatura">Fatura em aberto</h2>
          <p>
            {payable.description}:{' '}
            <strong>{formatMoney(payable.amountCents, payable.currency)}</strong>, com vencimento em{' '}
            {formatDate(payable.dueAt)}.
          </p>
          {o.checkout.available ? (
            <button
              type="button"
              disabled={p.busy}
              onClick={() => p.onCheckout({ invoiceId: payable.id })}
            >
              {o.checkout.simulated ? 'Pagar (simulação)' : 'Pagar fatura'}
            </button>
          ) : (
            <p className="muted">
              O pagamento pelo app não está disponível. Fale com a nossa equipe.
            </p>
          )}
        </section>
      )}

      {!checkout && <Plans {...p} />}

      <section className="panel" aria-labelledby="faturas">
        <h2 id="faturas">Faturas</h2>
        {p.invoices.length === 0 ? (
          <p className="muted">Nenhuma fatura até agora.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Descrição</th>
                  <th scope="col">Valor</th>
                  <th scope="col">Vencimento</th>
                  <th scope="col">Situação</th>
                </tr>
              </thead>
              <tbody>
                {p.invoices.map((i) => (
                  <tr key={i.id}>
                    <td>
                      {i.description}
                      {i.simulated && <span className="muted"> (simulação)</span>}
                    </td>
                    <td data-label="Valor">{formatMoney(i.amountCents, i.currency)}</td>
                    <td data-label="Vencimento">{formatDate(i.dueAt)}</td>
                    <td data-label="Situação">
                      {INVOICE_LABELS[i.status]}
                      {i.paidAt && <span className="muted"> em {formatDate(i.paidAt)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted">Estas faturas não são documento fiscal.</p>
      </section>

      <CancelSection {...p} />
    </>
  );
}

function OpenCheckout({
  checkout: c,
  busy,
  waiting,
  onSimulate,
  onCancelCheckout,
}: SubscriptionViewProps & { checkout: Checkout }) {
  return (
    <section className="panel panel-accent" aria-labelledby="pagamento">
      <h2 id="pagamento">{c.simulated ? 'Pagamento (simulação)' : 'Pagamento'}</h2>
      <p>
        {c.description}: <strong>{formatMoney(c.amountCents, c.currency)}</strong>
      </p>
      {waiting ? (
        <p className="muted" role="status">
          {c.simulated ? 'Aguardando a confirmação da simulação…' : 'Aguardando a confirmação…'}
        </p>
      ) : (
        <p className="muted">
          {c.simulated
            ? 'Escolha o que o pagamento simulado deve fazer. Nada sai da sua conta.'
            : 'O plano começa a valer quando o pagamento for confirmado.'}
        </p>
      )}
      <div className="actions-row">
        {c.simulated ? (
          <>
            <button type="button" disabled={busy} onClick={() => onSimulate(c.id, 'confirmed')}>
              Simular aprovação
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onSimulate(c.id, 'failed')}
            >
              Simular recusa
            </button>
          </>
        ) : (
          c.url?.startsWith('https://') && (
            <a className="button-link" href={c.url} rel="noreferrer">
              Ir para o pagamento
            </a>
          )
        )}
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => onCancelCheckout(c.id)}
        >
          Desistir
        </button>
      </div>
    </section>
  );
}

function Plans({ overview: o, plans, busy, onCheckout, onChangePlan }: SubscriptionViewProps) {
  const action = planAction(o);
  const current = o.subscription?.plan?.price?.id;
  const pending = o.subscription?.pendingPlan?.price?.id;
  if (plans.length === 0) {
    return (
      <section className="panel" aria-labelledby="planos">
        <h2 id="planos">Planos</h2>
        <p className="muted">
          Os planos ainda não foram publicados. Quando houver novidade, ela aparece aqui.
        </p>
      </section>
    );
  }
  return (
    <section className="panel" aria-labelledby="planos">
      <h2 id="planos">Planos</h2>
      {action === 'change' && (
        <p className="muted">
          A troca passa a valer na próxima fatura. Até lá, o plano atual continua igual.
        </p>
      )}
      {!o.checkout.available && (
        <p className="muted">
          A contratação pelo app ainda não está disponível. Para contratar, fale com a nossa equipe.
        </p>
      )}
      <ul className="cards">
        {plans.map((plan) => (
          <li key={plan.versionId}>
            <div className="card-static">
              <span className="card-title">{plan.name}</span>
              {plan.description && <span className="muted">{plan.description}</span>}
              <ul className="plan-lines">
                {planLines(plan).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {plan.prices.length === 0 && (
                <span className="muted">Preço sob consulta: fale com a nossa equipe.</span>
              )}
              {plan.prices.map((price) => (
                <div key={price.id} className="plan-price">
                  <span>
                    <strong>{formatMoney(price.amountCents, price.currency)}</strong>{' '}
                    <span className="muted">{INTERVAL_LABELS[price.interval]}</span>
                  </span>
                  {price.id === current && action !== 'contract' ? (
                    <span className="muted">Plano atual</span>
                  ) : price.id === pending ? (
                    <span className="muted">Troca agendada</span>
                  ) : (
                    action && (
                      <button
                        type="button"
                        className={action === 'change' ? 'secondary' : undefined}
                        disabled={busy}
                        aria-label={`${action === 'contract' ? 'Contratar' : 'Trocar para'} ${plan.name}, ${INTERVAL_LABELS[price.interval]}`}
                        onClick={() =>
                          action === 'contract'
                            ? onCheckout({ priceId: price.id })
                            : onChangePlan(price.id)
                        }
                      >
                        {action === 'contract' ? 'Contratar' : 'Trocar'}
                      </button>
                    )
                  )}
                </div>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CancelSection({ overview: o, busy, onCancel }: SubscriptionViewProps) {
  const confirm = useConfirm();
  const [asking, setAsking] = useState(false);
  const s = o.subscription;
  if (!s || !['ACTIVE', 'PAST_DUE', 'SUSPENDED'].includes(s.status) || s.cancelAtPeriodEnd) {
    return null;
  }
  const active = s.status === 'ACTIVE';
  return (
    <section className="panel danger-zone" aria-labelledby="cancelar">
      <h2 id="cancelar">Cancelar assinatura</h2>
      <p className="muted">
        {active
          ? `Você pode cancelar no fim do período já pago (${formatDate(s.currentPeriodEnd!)}) ou agora. `
          : 'A fatura em aberto é anulada e o acesso fica só de consulta. '}
        Seus dados não são apagados. Para apagar tudo, encerre a organização em Configurações.
      </p>
      {!asking ? (
        <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(true)}>
          Cancelar assinatura
        </button>
      ) : (
        <div className="actions-row">
          {active && (
            <button type="button" disabled={busy} onClick={() => onCancel('period_end')}>
              Cancelar no fim do período
            </button>
          )}
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={async () => {
              const ok = await confirm({
                title: 'Cancelar a assinatura agora?',
                effect:
                  'A coleta para na hora e o acesso fica só de consulta. Os dados não são apagados.',
                undo: 'Não. Para voltar a coletar, é preciso assinar de novo.',
                affected: 'Toda a organização: nenhum banco continua sendo acompanhado.',
                action: 'Cancelar agora',
              });
              if (ok) onCancel('now');
            }}
          >
            Cancelar agora e parar a coleta
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setAsking(false)}
          >
            Voltar
          </button>
        </div>
      )}
    </section>
  );
}
