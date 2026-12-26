import type { BillingInterval, SubscriptionStatus } from '@advisor/contracts';

export const DAY_MS = 86_400_000;

/** Avisos antes do fim do teste, em dias (E03-06). O último, no dia, é o de teste encerrado. */
export const TRIAL_NOTICE_DAYS = [3, 1] as const;

/**
 * Soma um ciclo mantendo o dia do contrato: 31/jan → 28/fev → 31/mar. Tudo em UTC.
 */
export function addInterval(start: Date, interval: BillingInterval, anchorDay: number): Date {
  const months = start.getUTCMonth() + (interval === 'year' ? 12 : 1);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), months + 1, 0)).getUTCDate();
  const end = new Date(start);
  end.setUTCFullYear(start.getUTCFullYear(), months, Math.min(anchorDay, lastDay));
  return end;
}

export interface ScheduleInput {
  status: SubscriptionStatus;
  createdAt: Date;
  trialEndsAt: Date | null;
  trialNoticeDays: number | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  pastDueAt: Date | null;
  /** Do contrato (versão do plano). */
  graceDays: number | null;
  invoiceLeadDays: number;
  /** Vencimento da fatura em aberto, se houver. */
  openInvoiceDueAt: Date | null;
}

export type Step =
  | { kind: 'trial_notice'; days: number; at: Date }
  | { kind: 'trial_end' | 'period_end' | 'issue_invoice' | 'overdue' | 'suspend'; at: Date };

const before = (d: Date, days: number) => new Date(d.getTime() - days * DAY_MS);

/**
 * O próximo passo que depende só do tempo, ou `null`. Função pura: o worker executa o passo quando
 * `at` chega e pergunta de novo, então uma parada longa recupera tudo na ordem.
 */
export function nextStep(s: ScheduleInput, now: Date): Step | null {
  switch (s.status) {
    case 'TRIALING': {
      const end = s.trialEndsAt!;
      if (end <= now) return { kind: 'trial_end', at: end };
      const pending = TRIAL_NOTICE_DAYS.filter(
        (d) =>
          before(end, d) > s.createdAt && (s.trialNoticeDays === null || d < s.trialNoticeDays),
      );
      // Avisos atrasados: só o mais recente interessa.
      const due = pending.filter((d) => before(end, d) <= now);
      const days = due.length ? Math.min(...due) : pending.length ? Math.max(...pending) : null;
      return days === null
        ? { kind: 'trial_end', at: end }
        : { kind: 'trial_notice', days, at: before(end, days) };
    }
    case 'ACTIVE': {
      const end = s.currentPeriodEnd!;
      if (s.cancelAtPeriodEnd) return { kind: 'period_end', at: end };
      return s.openInvoiceDueAt
        ? { kind: 'overdue', at: s.openInvoiceDueAt }
        : { kind: 'issue_invoice', at: before(end, s.invoiceLeadDays) };
    }
    case 'PAST_DUE':
      return s.graceDays === null
        ? null
        : { kind: 'suspend', at: new Date(s.pastDueAt!.getTime() + s.graceDays * DAY_MS) };
    default:
      return null;
  }
}
