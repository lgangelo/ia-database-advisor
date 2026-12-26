'use client';

import type {
  BillingAccess,
  BillingOverview,
  CancelSubscriptionRequest,
  Checkout,
  Invoice,
  ListInvoicesResponse,
  ListPlansResponse,
  Plan,
  SimulatePaymentRequest,
  StartCheckoutRequest,
} from '@advisor/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { accessBanner, billingPath, canManageBilling } from '@/lib/billing';
import { SubscriptionView } from './SubscriptionView';

interface Data {
  overview: BillingOverview;
  plans: Plan[];
  invoices: Invoice[];
}

/** Assinatura da organização: situação, plano, pagamento e faturas (E07). */
export function Subscription() {
  const { org } = useWorkspace();
  if (!org) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            {org.role === 'billing' ? (
              org.name
            ) : (
              <a href={billingPath(org.id).replace(/\/assinatura$/, '')}>Configurações</a>
            )}
          </p>
          <h1>Assinatura</h1>
        </div>
      </div>
      {canManageBilling(org.role) ? <Manage orgId={org.id} /> : <Situation orgId={org.id} />}
    </>
  );
}

/** Quem não cuida da assinatura vê só a situação do acesso, sem valores. */
function Situation({ orgId }: { orgId: string }) {
  const [access, setAccess] = useState<BillingAccess | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<BillingAccess>(`/orgs/${encodeURIComponent(orgId)}/billing/access`)
      .then(setAccess)
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [orgId]);
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!access) return <p className="loading">Carregando…</p>;
  return (
    <section className="panel">
      <h2>Situação</h2>
      <p>{accessBanner(access, Date.now())?.text ?? 'O acesso está liberado.'}</p>
      <p className="muted">Plano e faturas aparecem só para o proprietário e para o financeiro.</p>
    </section>
  );
}

function Manage({ orgId }: { orgId: string }) {
  const base = `/orgs/${encodeURIComponent(orgId)}/billing`;
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Contratação cujo pagamento foi enviado e ainda não foi confirmado. */
  const [waiting, setWaiting] = useState<string | null>(null);
  // A chave se mantém enquanto o pedido é o mesmo: repetir depois de uma falha não duplica nada.
  const attempt = useRef<{ target: string; key: string } | null>(null);

  const load = useCallback(async () => {
    const [overview, plans, invoices] = await Promise.all([
      api.get<BillingOverview>(`${base}/overview`),
      api.get<ListPlansResponse>(`${base}/plans`),
      api.get<ListInvoicesResponse>(`${base}/invoices`),
    ]);
    setData({ overview, plans: plans.items, invoices: invoices.items });
    return overview;
  }, [base]);

  useEffect(() => {
    load().catch((err: unknown) => setError(errorMessage(err)));
  }, [load]);

  // Quem confirma é o provedor, por fora desta tela: acompanha por até 1 minuto.
  useEffect(() => {
    if (!waiting) return;
    let left = 30;
    const timer = setInterval(() => {
      left -= 1;
      api
        .get<Checkout>(`${base}/checkout/${waiting}`)
        .then(async (c) => {
          if (c.status === 'open' && left > 0) return;
          clearInterval(timer);
          setWaiting(null);
          await load();
          setNotice(
            c.status === 'completed'
              ? c.simulated
                ? 'Pagamento simulado confirmado. A assinatura está ativa.'
                : 'Pagamento confirmado. A assinatura está ativa.'
              : c.status === 'open'
                ? 'O pagamento ainda não foi confirmado. Volte em alguns minutos.'
                : null,
          );
        })
        .catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [waiting, base, load]);

  async function act(fn: () => Promise<unknown>, done: string | null) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
      if (done) setNotice(done);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function checkout(body: StartCheckoutRequest) {
    const target = JSON.stringify(body);
    if (attempt.current?.target !== target) {
      attempt.current = { target, key: crypto.randomUUID() };
    }
    const { key } = attempt.current;
    void act(async () => {
      await api.post<Checkout>(`${base}/checkout`, body, { 'Idempotency-Key': key });
      attempt.current = null;
    }, null);
  }

  function simulate(id: string, outcome: SimulatePaymentRequest['outcome']) {
    void act(
      async () => {
        await api.post(`${base}/checkout/${id}/simulate`, { outcome });
        if (outcome === 'confirmed') setWaiting(id);
      },
      outcome === 'failed'
        ? 'Pagamento recusado na simulação. Nada mudou; você pode tentar de novo.'
        : null,
    );
  }

  if (!data) {
    return error ? <Notice kind="error">{error}</Notice> : <p className="loading">Carregando…</p>;
  }
  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice>{notice}</Notice>}
      <SubscriptionView
        {...data}
        busy={busy || waiting !== null}
        waiting={waiting !== null}
        onCheckout={checkout}
        onSimulate={simulate}
        onCancelCheckout={(id) =>
          void act(() => api.post(`${base}/checkout/${id}/cancel`), 'Pedido cancelado.')
        }
        onChangePlan={(priceId) =>
          void act(
            () => api.post(`${base}/subscription/change-plan`, { priceId }),
            priceId ? 'Troca agendada para a próxima fatura.' : 'Troca de plano desfeita.',
          )
        }
        onCancel={(when: CancelSubscriptionRequest['when']) =>
          void act(
            () => api.post(`${base}/subscription/cancel`, { when }),
            when === 'now' ? 'Assinatura encerrada.' : 'Cancelamento agendado.',
          )
        }
        onUndoCancel={() =>
          void act(() => api.post(`${base}/subscription/reactivate`), 'Cancelamento desfeito.')
        }
      />
    </>
  );
}
