import type { SubscriptionStatus } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  accessOf,
  addInterval,
  nextStep,
  type ScheduleInput,
  transition,
  TRANSITIONS,
} from './index';

const d = (iso: string) => new Date(iso);
const base: ScheduleInput = {
  status: 'ACTIVE',
  createdAt: d('2027-01-01T12:00:00Z'),
  trialEndsAt: null,
  trialNoticeDays: null,
  currentPeriodEnd: d('2027-02-10T12:00:00Z'),
  cancelAtPeriodEnd: false,
  pastDueAt: null,
  graceDays: 5,
  invoiceLeadDays: 3,
  openInvoiceDueAt: null,
};

describe('máquina de estados', () => {
  const ALL: (SubscriptionStatus | null)[] = [
    null,
    'PENDING',
    'TRIALING',
    'ACTIVE',
    'PAST_DUE',
    'SUSPENDED',
    'CANCELLED',
    'EXPIRED',
  ];

  it('recusa toda passagem que não está na tabela', () => {
    for (const [event, t] of Object.entries(TRANSITIONS)) {
      for (const from of ALL) {
        const go = () => transition(from, event as keyof typeof TRANSITIONS, t.by[0]!);
        if (t.from.includes(from)) expect(go()).toBe(t.to);
        else expect(go).toThrow(/não permite/);
      }
    }
  });

  it('só o provedor de pagamento ativa; a pessoa não', () => {
    expect(transition('PENDING', 'payment_confirmed', 'provider')).toBe('ACTIVE');
    expect(() => transition('PENDING', 'payment_confirmed', 'user')).toThrow();
    const intoActive = Object.values(TRANSITIONS).filter((t) => t.to === 'ACTIVE');
    expect(intoActive.map((t) => t.by)).toEqual([['provider']]);
  });

  it('acesso: piloto e contratação abandonada não perdem nada; fim é só consulta', () => {
    expect(ALL.map(accessOf)).toEqual([
      'pilot',
      'pilot',
      'full',
      'full',
      'full',
      'read_only',
      'read_only',
      'read_only',
    ]);
  });
});

describe('ciclo', () => {
  it('mantém o dia do contrato em meses curtos e no ano bissexto', () => {
    const feb = addInterval(d('2027-01-31T10:00:00Z'), 'month', 31);
    expect(feb.toISOString()).toBe('2027-02-28T10:00:00.000Z');
    expect(addInterval(feb, 'month', 31).toISOString()).toBe('2027-03-31T10:00:00.000Z');
    expect(addInterval(d('2027-12-15T00:00:00Z'), 'month', 15).toISOString()).toBe(
      '2028-01-15T00:00:00.000Z',
    );
    expect(addInterval(d('2028-02-29T00:00:00Z'), 'year', 29).toISOString()).toBe(
      '2029-02-28T00:00:00.000Z',
    );
  });
});

describe('próximo passo pelo tempo', () => {
  const trial: ScheduleInput = {
    ...base,
    status: 'TRIALING',
    trialEndsAt: d('2027-01-11T12:00:00Z'),
  };

  it('teste: avisa a 3 e a 1 dia do fim, depois encerra', () => {
    const at = (iso: string, trialNoticeDays: number | null) =>
      nextStep({ ...trial, trialNoticeDays }, d(iso));
    expect(at('2027-01-02T00:00:00Z', null)).toEqual({
      kind: 'trial_notice',
      days: 3,
      at: d('2027-01-08T12:00:00Z'),
    });
    expect(at('2027-01-08T13:00:00Z', 3)).toMatchObject({ kind: 'trial_notice', days: 1 });
    expect(at('2027-01-10T13:00:00Z', 1)).toEqual({ kind: 'trial_end', at: trial.trialEndsAt });
  });

  it('teste: depois de uma parada, manda só o aviso mais recente; vencido, só encerra', () => {
    expect(nextStep(trial, d('2027-01-10T18:00:00Z'))).toMatchObject({ days: 1 });
    expect(nextStep(trial, d('2027-01-20T00:00:00Z'))).toMatchObject({ kind: 'trial_end' });
  });

  it('teste mais curto que o aviso não avisa no primeiro minuto', () => {
    const short = { ...trial, trialEndsAt: d('2027-01-03T12:00:00Z') };
    expect(nextStep(short, d('2027-01-01T12:00:01Z'))).toMatchObject({ days: 1 });
  });

  it('ativa: emite a fatura com antecedência e marca atraso no vencimento', () => {
    expect(nextStep(base, base.createdAt)).toEqual({
      kind: 'issue_invoice',
      at: d('2027-02-07T12:00:00Z'),
    });
    const openInvoiceDueAt = base.currentPeriodEnd;
    expect(nextStep({ ...base, openInvoiceDueAt }, base.createdAt)).toMatchObject({
      kind: 'overdue',
      at: openInvoiceDueAt,
    });
    expect(nextStep({ ...base, cancelAtPeriodEnd: true }, base.createdAt)).toMatchObject({
      kind: 'period_end',
    });
  });

  it('em atraso: sem tolerância definida no plano, nunca suspende sozinho', () => {
    const late = { ...base, status: 'PAST_DUE' as const, pastDueAt: d('2027-02-10T12:00:00Z') };
    expect(nextStep(late, base.createdAt)).toEqual({
      kind: 'suspend',
      at: d('2027-02-15T12:00:00Z'),
    });
    expect(nextStep({ ...late, graceDays: null }, base.createdAt)).toBeNull();
  });
});
