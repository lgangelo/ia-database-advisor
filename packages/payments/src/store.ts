import { type Clock, newId } from '@advisor/core';
import type pg from 'pg';
import { type PaymentEvent, paymentEventSchema } from './provider';

type Queryable = Pick<pg.PoolClient, 'query'>;

export type StoreResult = 'stored' | 'duplicate' | 'unmatched';

/**
 * Guarda um evento já autenticado (E05-04). Único por (provedor, id do evento): reenvio do gateway
 * não vira segundo processamento. Função SQL `advisor.store_billing_event` (migration 0016).
 */
export async function storePaymentEvent(
  pool: Queryable,
  clock: Clock,
  provider: string,
  event: PaymentEvent,
): Promise<StoreResult> {
  const { rows } = await pool.query<{ r: StoreResult }>(
    'SELECT advisor.store_billing_event($1, $2, $3, $4, $5, $6, $7) AS r',
    [newId(), provider, event.eventId, event.type, event.reference, event, clock.now()],
  );
  return rows[0]!.r;
}

export interface DueEvent {
  orgId: string;
  eventId: string;
}

export async function dueEvents(pool: Queryable, now: Date): Promise<DueEvent[]> {
  const { rows } = await pool.query<{ organization_id: string; event_id: string }>(
    'SELECT organization_id, event_id FROM advisor.billing_events_due($1)',
    [now],
  );
  return rows.map((r) => ({ orgId: r.organization_id, eventId: r.event_id }));
}

/** Trava o evento para processar; `null` se outro processo já terminou. */
export async function claimEvent(
  client: Queryable,
  orgId: string,
  eventId: string,
): Promise<{ provider: string; event: PaymentEvent } | null> {
  const { rows } = await client.query<{ provider: string; payload: unknown }>(
    `SELECT provider, payload FROM billing_events
      WHERE id = $1 AND organization_id = $2 AND status = 'received' FOR UPDATE`,
    [eventId, orgId],
  );
  return rows[0]
    ? { provider: rows[0].provider, event: paymentEventSchema.parse(rows[0].payload) }
    : null;
}

export async function finishEvent(
  client: Queryable,
  eventId: string,
  status: 'processed' | 'ignored' | 'review',
  reason: string | null,
  now: Date,
): Promise<void> {
  await client.query(
    'UPDATE billing_events SET status = $2, reason = $3, processed_at = $4 WHERE id = $1',
    [eventId, status, reason, now],
  );
}

export const MAX_EVENT_ATTEMPTS = 8;

/** Falha ao processar: nova tentativa com espera crescente (até 1 h); esgotou, fica `failed`. */
export async function retryEvent(client: Queryable, eventId: string, now: Date): Promise<boolean> {
  const { rows } = await client.query<{ status: string }>(
    `UPDATE billing_events
        SET attempts = attempts + 1,
            status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END,
            next_attempt_at = $2::timestamptz + make_interval(secs => LEAST(3600, 30 * power(2, attempts)))
      WHERE id = $1 AND status = 'received' RETURNING status`,
    [eventId, now, MAX_EVENT_ATTEMPTS],
  );
  return rows[0]?.status === 'received';
}

const STATUS = {
  'payment.pending': 'pending',
  'payment.failed': 'failed',
  'payment.expired': 'expired',
  'payment.confirmed': 'confirmed',
  'payment.refunded': 'refunded',
  'payment.charged_back': 'charged_back',
} as const satisfies Record<PaymentEvent['type'], string>;

/** Situações que não voltam: um "pendente" atrasado não desfaz uma confirmação. */
const RANK = `CASE %s WHEN 'confirmed' THEN 1 WHEN 'refunded' THEN 2 WHEN 'charged_back' THEN 2 ELSE 0 END`;

/** Registra (ou atualiza) o pagamento e devolve o id dele. */
export async function recordPayment(
  client: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    provider: string;
    simulated: boolean;
    event: PaymentEvent;
    now: Date;
  },
): Promise<string> {
  const { event: e } = input;
  await client.query(
    `INSERT INTO payments AS p
       (id, organization_id, invoice_id, provider, provider_payment_id, status, method,
        amount_cents, currency, simulated, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     ON CONFLICT (provider, provider_payment_id) DO UPDATE
       SET status = EXCLUDED.status, method = COALESCE(EXCLUDED.method, p.method),
           updated_at = EXCLUDED.updated_at
     WHERE ${RANK.replace('%s', 'EXCLUDED.status')} >= ${RANK.replace('%s', 'p.status')}`,
    [
      newId(),
      input.orgId,
      input.invoiceId,
      input.provider,
      e.paymentId,
      STATUS[e.type],
      e.method,
      e.amountCents,
      e.currency,
      input.simulated,
      input.now,
    ],
  );
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM payments WHERE provider = $1 AND provider_payment_id = $2',
    [input.provider, e.paymentId],
  );
  return rows[0]!.id;
}

export async function findProviderCustomer(
  client: Queryable,
  orgId: string,
  provider: string,
): Promise<string | null> {
  const { rows } = await client.query<{ provider_customer_id: string }>(
    'SELECT provider_customer_id FROM provider_customers WHERE organization_id = $1 AND provider = $2',
    [orgId, provider],
  );
  return rows[0]?.provider_customer_id ?? null;
}

export async function saveProviderCustomer(
  client: Queryable,
  orgId: string,
  provider: string,
  providerCustomerId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO provider_customers (organization_id, provider, provider_customer_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [orgId, provider, providerCustomerId],
  );
}
