import type { BillingAccess, BillingOverview, Invoice, Plan } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  SubscriptionView,
  type SubscriptionViewProps,
} from '@/app/orgs/[orgId]/configuracoes/assinatura/SubscriptionView';
import { ApiClient } from '@/lib/api';
import { accessBanner, canManageBilling, planLines } from '@/lib/billing';
import { orgNav } from '@/lib/workspace';

const ID = '0190f000-0000-7000-8000-0000000000a1';
const price = { id: ID, interval: 'month' as const, amountCents: 123456, currency: 'BRL' };
// Valores fictícios, só para o teste.
const plan: Plan = {
  code: 'basico',
  name: 'Básico',
  description: '',
  versionId: ID,
  version: 1,
  features: { 'host_metrics.collect': true },
  limits: { 'agents.max': 1, 'instances.max': null, 'telemetry.max_samples_per_batch': 5000 },
  prices: [price],
};
const pilot: BillingOverview = {
  access: 'pilot',
  subscription: null,
  openInvoice: null,
  openCheckout: null,
  checkout: { available: false, simulated: false },
};
const active: BillingOverview = {
  access: 'full',
  subscription: {
    id: ID,
    status: 'ACTIVE',
    plan: { name: 'Básico', price },
    pendingPlan: null,
    trialEndsAt: null,
    currentPeriodEnd: '2027-02-28T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    suspendsAt: null,
    endedAt: null,
    simulated: true,
  },
  openInvoice: null,
  openCheckout: null,
  checkout: { available: true, simulated: true },
};
const invoice: Invoice = {
  id: ID,
  status: 'open',
  description: 'Básico, plano mensal',
  amountCents: 123456,
  currency: 'BRL',
  periodStart: '2027-02-28T12:00:00.000Z',
  periodEnd: '2027-03-28T12:00:00.000Z',
  dueAt: '2027-02-28T12:00:00.000Z',
  paidAt: null,
  createdAt: '2027-02-25T12:00:00.000Z',
  simulated: true,
};
const noop = () => undefined;
const html = (overview: BillingOverview, over: Partial<SubscriptionViewProps> = {}) =>
  renderToStaticMarkup(
    <SubscriptionView
      overview={overview}
      plans={[plan]}
      invoices={[]}
      busy={false}
      waiting={false}
      onCheckout={noop}
      onSimulate={noop}
      onCancelCheckout={noop}
      onChangePlan={noop}
      onCancel={noop}
      onUndoCancel={noop}
      {...over}
    />,
  );

describe('tela da assinatura', () => {
  it('piloto sem contratação pelo app: diz que não há cobrança e não oferece botão de compra', () => {
    const out = html(pilot);
    expect(out).toContain('não há cobrança');
    expect(out).toContain('ainda não está disponível');
    expect(out).not.toContain('<button');
    expect(out).not.toContain('Simulação');
  });

  it('com o provedor de simulação, avisa sempre que nada é cobrado', () => {
    const offer = html({ ...pilot, checkout: { available: true, simulated: true } });
    expect(offer).toContain('nenhuma cobrança é feita');
    expect(offer).toContain('Contratar');
    const paying = html({
      ...pilot,
      checkout: { available: true, simulated: true },
      openCheckout: {
        id: ID,
        status: 'open',
        invoiceId: ID,
        description: 'Básico, plano mensal',
        amountCents: 123456,
        currency: 'BRL',
        url: null,
        expiresAt: null,
        simulated: true,
      },
    });
    expect(paying).toContain('Simular aprovação');
    expect(paying).toContain('Pagamento (simulação)');
    // Histórico simulado continua rotulado mesmo se a simulação for desligada depois.
    expect(html(pilot, { invoices: [invoice] })).toContain('nenhuma cobrança é feita');
  });

  it('ativa troca de plano; suspensa só paga a fatura', () => {
    expect(html(active)).toContain('renova em 28 de fevereiro de 2027');
    expect(html(active)).toContain('Plano atual');
    const suspended = html({
      ...active,
      access: 'read_only',
      subscription: { ...active.subscription!, status: 'SUSPENDED' },
      openInvoice: invoice,
    });
    expect(suspended).toContain('Suspensa');
    expect(suspended).toContain('Pagar (simulação)');
    expect(suspended).not.toContain('>Contratar<');
    expect(suspended).not.toContain('>Trocar<');
  });

  it('mostra só limites que o cliente reconhece', () => {
    expect(planLines(plan)).toEqual([
      'Até 1 servidor',
      'Sem limite de bancos',
      'Métricas do servidor',
    ]);
  });
});

describe('faixa de acesso', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  const a = (over: Partial<BillingAccess>): BillingAccess => ({
    access: 'full',
    status: 'ACTIVE',
    endsAt: null,
    ...over,
  });
  it('só aparece quando há algo a saber', () => {
    expect(accessBanner(a({ access: 'pilot', status: null }), now)).toBeNull();
    expect(accessBanner(a({}), now)).toBeNull();
    const trial = (endsAt: string) => accessBanner(a({ status: 'TRIALING', endsAt }), now);
    expect(trial('2027-01-20T00:00:00Z')).toBeNull();
    expect(trial('2027-01-12T00:00:00Z')?.kind).toBe('info');
    expect(accessBanner(a({ status: 'PAST_DUE' }), now)?.kind).toBe('warning');
    expect(accessBanner(a({ status: 'SUSPENDED', access: 'read_only' }), now)?.kind).toBe('error');
  });
});

describe('papel Financeiro', () => {
  it('cuida da assinatura e só tem esse caminho no menu', () => {
    expect(
      (['owner', 'admin', 'member', 'viewer', 'billing'] as const).map(canManageBilling),
    ).toEqual([true, false, false, false, true]);
    expect(orgNav(ID, 'billing', false).map((i) => i.href)).toEqual([
      `/orgs/${ID}/configuracoes/assinatura`,
    ]);
  });
});

it('cabeçalho extra acompanha a repetição depois de renovar a sessão', async () => {
  const seen: (string | null)[] = [];
  let first = true;
  const client = new ApiClient({
    readCookie: () => undefined,
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/refresh')) return new Response(null, { status: 204 });
      seen.push(new Headers(init.headers).get('Idempotency-Key'));
      if (first) {
        first = false;
        return new Response('{}', { status: 401 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  await client.post('/x', {}, { 'Idempotency-Key': 'chave-unica' });
  expect(seen).toEqual(['chave-unica', 'chave-unica']);
});
