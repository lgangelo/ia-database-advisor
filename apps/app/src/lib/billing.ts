import type {
  BillingAccess,
  BillingInterval,
  BillingOverview,
  Invoice,
  Role,
  SubscriptionStatus,
} from '@advisor/contracts';

/** Espelha `billing.manage` da API, só para a tela; quem decide é o servidor. */
export function canManageBilling(role: Role): boolean {
  return role === 'owner' || role === 'billing';
}

export function billingPath(orgId: string): string {
  return `/orgs/${encodeURIComponent(orgId)}/configuracoes/assinatura`;
}

const DATE = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' });
export const formatDate = (iso: string) => DATE.format(new Date(iso));

export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency }).format(cents / 100);
}

export const INTERVAL_LABELS: Record<BillingInterval, string> = {
  month: 'por mês',
  year: 'por ano',
};

export const STATUS_LABELS: Record<SubscriptionStatus, string> = {
  PENDING: 'Piloto',
  TRIALING: 'Em teste',
  ACTIVE: 'Ativa',
  PAST_DUE: 'Em atraso',
  SUSPENDED: 'Suspensa',
  CANCELLED: 'Cancelada',
  EXPIRED: 'Teste encerrado',
};

/** Cor só para situação: verde em dia, amarelo pede atenção, vermelho parou. */
export type Tone = 'ok' | 'warn' | 'bad' | 'neutral';
export function statusTone(status: SubscriptionStatus | null): Tone {
  switch (status) {
    case 'TRIALING':
    case 'ACTIVE':
      return 'ok';
    case 'PAST_DUE':
      return 'warn';
    case 'SUSPENDED':
    case 'CANCELLED':
    case 'EXPIRED':
      return 'bad';
    default:
      return 'neutral';
  }
}

export const INVOICE_LABELS: Record<Invoice['status'], string> = {
  open: 'Em aberto',
  paid: 'Paga',
  void: 'Anulada',
};

const READ_ONLY =
  'Tudo o que já foi coletado continua disponível para consulta, mas a coleta parou e nada novo pode ser cadastrado.';

/** O que a situação significa, em uma ou duas frases. */
export function situationText(o: BillingOverview): string {
  const s = o.subscription;
  switch (s?.status) {
    case undefined:
    case 'PENDING':
      return 'Sua organização participa do piloto: o acesso está liberado e não há cobrança.';
    case 'TRIALING':
      return `O teste vai até ${formatDate(s.trialEndsAt!)}. Depois dessa data a coleta para, e nada é apagado.`;
    case 'ACTIVE':
      return s.cancelAtPeriodEnd
        ? `O cancelamento está agendado. O acesso continua até ${formatDate(s.currentPeriodEnd!)} e não haverá nova fatura.`
        : `A assinatura está em dia e renova em ${formatDate(s.currentPeriodEnd!)}.`;
    case 'PAST_DUE':
      return s.suspendsAt
        ? `A fatura venceu. O acesso continua normal até ${formatDate(s.suspendsAt)}; depois, a coleta para até o pagamento.`
        : 'A fatura venceu. O acesso continua normal por enquanto.';
    case 'SUSPENDED':
      return `A assinatura está suspensa por falta de pagamento. ${READ_ONLY} Pague a fatura para voltar.`;
    case 'CANCELLED':
      return `A assinatura foi encerrada. ${READ_ONLY}`;
    case 'EXPIRED':
      return `O período de teste terminou. ${READ_ONLY}`;
  }
}

/** Limites que o cliente reconhece; os demais são proteção técnica e não aparecem. */
const LIMIT_LABELS: [string, string, string][] = [
  ['agents.max', 'servidor', 'servidores'],
  ['instances.max', 'banco', 'bancos'],
  ['panels.max', 'painel personalizado', 'painéis personalizados'],
  ['alerts.max_destinations', 'destino de alerta', 'destinos de alerta'],
];

export function planLines(plan: {
  features: Record<string, boolean>;
  limits: Record<string, number | null>;
}): string[] {
  const lines = LIMIT_LABELS.filter(([key]) => key in plan.limits).map(([key, one, many]) => {
    const n = plan.limits[key];
    if (n === null || n === undefined) return `Sem limite de ${many}`;
    return `Até ${n.toLocaleString('pt-BR')} ${n === 1 ? one : many}`;
  });
  if (plan.features['host_metrics.collect']) lines.push('Métricas do servidor');
  return lines;
}

/** Só é possível contratar fora de uma assinatura em curso; em curso, é troca de plano. */
export function planAction(o: BillingOverview): 'contract' | 'change' | null {
  const s = o.subscription;
  if (!s || ['PENDING', 'TRIALING', 'CANCELLED', 'EXPIRED'].includes(s.status)) {
    return o.checkout.available ? 'contract' : null;
  }
  return s.status === 'ACTIVE' && !s.cancelAtPeriodEnd ? 'change' : null;
}

const DAY_MS = 86_400_000;

/** Faixa no topo das telas: só quando há algo a saber. */
export function accessBanner(
  a: BillingAccess,
  now: number,
): { kind: 'info' | 'warning' | 'error'; text: string } | null {
  if (a.status === 'SUSPENDED') {
    return {
      kind: 'error',
      text: 'Assinatura suspensa: a coleta está parada e só é possível consultar.',
    };
  }
  if (a.access === 'read_only') {
    return {
      kind: 'warning',
      text:
        a.status === 'EXPIRED'
          ? 'O período de teste terminou: a coleta está parada e só é possível consultar.'
          : 'A assinatura foi encerrada: a coleta está parada e só é possível consultar.',
    };
  }
  if (a.status === 'PAST_DUE') {
    return { kind: 'warning', text: 'Há uma fatura em atraso. O acesso continua por enquanto.' };
  }
  if (a.endsAt && Date.parse(a.endsAt) - now <= 3 * DAY_MS) {
    return {
      kind: 'info',
      text:
        a.status === 'TRIALING'
          ? `O período de teste termina em ${formatDate(a.endsAt)}.`
          : `A assinatura termina em ${formatDate(a.endsAt)}.`,
    };
  }
  return null;
}
