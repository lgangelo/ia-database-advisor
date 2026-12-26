import { type BillingAccessLevel, ErrorCodes, type SubscriptionStatus } from '@advisor/contracts';
import { AppError } from '@advisor/core';

/** Quem pode causar a passagem. `user` ainda passa pela permissão `billing.manage` na API. */
export type BillingActorType = 'user' | 'system' | 'provider';

export type SubscriptionEvent =
  | 'trial_started'
  | 'contract_started'
  | 'payment_confirmed'
  | 'payment_overdue'
  | 'grace_ended'
  | 'trial_ended'
  | 'cancelled'
  | 'period_ended';

interface Transition {
  /** `null` = organização piloto, ainda sem assinatura. */
  from: readonly (SubscriptionStatus | null)[];
  to: SubscriptionStatus;
  by: readonly BillingActorType[];
}

/**
 * Máquina de estados da assinatura (E04-02, T-141; docs/BILLING.md). É a única fonte das passagens:
 * o que não está aqui é recusado. Pagamento confirmado traz de volta qualquer estado ("reativado").
 */
export const TRANSITIONS: Readonly<Record<SubscriptionEvent, Transition>> = {
  trial_started: { from: [null], to: 'TRIALING', by: ['user'] },
  contract_started: { from: [null, 'PENDING'], to: 'PENDING', by: ['user'] },
  payment_confirmed: {
    from: ['PENDING', 'TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED', 'EXPIRED'],
    to: 'ACTIVE',
    by: ['provider'],
  },
  payment_overdue: { from: ['ACTIVE'], to: 'PAST_DUE', by: ['system'] },
  grace_ended: { from: ['PAST_DUE'], to: 'SUSPENDED', by: ['system'] },
  trial_ended: { from: ['TRIALING'], to: 'EXPIRED', by: ['system'] },
  cancelled: {
    from: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED'],
    to: 'CANCELLED',
    by: ['user'],
  },
  period_ended: { from: ['ACTIVE'], to: 'CANCELLED', by: ['system'] },
};

export function invalidState(message: string): AppError {
  return new AppError('conflict', ErrorCodes.BILLING_STATE_INVALID, message);
}

export function transition(
  from: SubscriptionStatus | null,
  event: SubscriptionEvent,
  by: BillingActorType,
): SubscriptionStatus {
  const t = TRANSITIONS[event];
  if (!t.from.includes(from) || !t.by.includes(by)) {
    throw invalidState('A situação atual da assinatura não permite esta ação.');
  }
  return t.to;
}

/**
 * O que cada situação libera. Em atraso o acesso continua (é o período de tolerância); suspensa,
 * cancelada ou expirada só consulta: nada é apagado. PENDING é o piloto que começou a contratar e
 * ainda não pagou: desistir não pode tirar o acesso que ele já tinha.
 */
export function accessOf(status: SubscriptionStatus | null): BillingAccessLevel {
  switch (status) {
    case null:
    case 'PENDING':
      return 'pilot';
    case 'TRIALING':
    case 'ACTIVE':
    case 'PAST_DUE':
      return 'full';
    default:
      return 'read_only';
  }
}
