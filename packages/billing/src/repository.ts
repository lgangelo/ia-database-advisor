import type {
  BillingInterval,
  Checkout,
  Invoice,
  PlanPrice,
  SubscriptionStatus,
} from '@advisor/contracts';
import type pg from 'pg';

export type Queryable = Pick<pg.PoolClient, 'query'>;

/** Assinatura com os termos do contrato (versão do plano e preço). */
export interface SubscriptionRow {
  id: string;
  status: SubscriptionStatus;
  plan_version_id: string | null;
  price_id: string | null;
  pending_price_id: string | null;
  trial_ends_at: Date | null;
  trial_notice_days: number | null;
  current_period_start: Date | null;
  current_period_end: Date | null;
  anchor_day: number | null;
  cancel_at_period_end: boolean;
  past_due_at: Date | null;
  ended_at: Date | null;
  simulated: boolean;
  created_at: Date;
}

export interface PriceRow {
  id: string;
  plan_version_id: string;
  interval: BillingInterval;
  amount_cents: string;
  currency: string;
  plan_name: string;
  /** Ainda à venda? */
  current: boolean;
}

export interface InvoiceRow {
  id: string;
  subscription_id: string;
  status: Invoice['status'];
  price_id: string;
  description: string;
  amount_cents: string;
  currency: string;
  period_start: Date | null;
  period_end: Date | null;
  due_at: Date;
  paid_at: Date | null;
  paid_by: string | null;
  simulated: boolean;
  created_at: Date;
}

export interface CheckoutRow {
  id: string;
  invoice_id: string;
  status: Checkout['status'];
  provider: string;
  provider_checkout_id: string | null;
  url: string | null;
  expires_at: Date | null;
  idempotency_key: string;
  simulated: boolean;
}

export async function getSubscription(
  client: Queryable,
  orgId: string,
): Promise<SubscriptionRow | null> {
  const { rows } = await client.query<SubscriptionRow>(
    `SELECT id, status, plan_version_id, price_id, pending_price_id, trial_ends_at,
            trial_notice_days, current_period_start, current_period_end, anchor_day,
            cancel_at_period_end, past_due_at, ended_at, simulated, created_at
       FROM subscriptions WHERE organization_id = $1`,
    [orgId],
  );
  return rows[0] ?? null;
}

export async function getVersion(client: Queryable, id: string) {
  const { rows } = await client.query<{
    name: string;
    grace_days: number | null;
    invoice_lead_days: number;
  }>(
    `SELECT p.name, v.grace_days, v.invoice_lead_days
       FROM plan_versions v JOIN plans p ON p.id = v.plan_id WHERE v.id = $1`,
    [id],
  );
  return rows[0]!;
}

export async function getPrice(client: Queryable, id: string, now: Date): Promise<PriceRow | null> {
  const { rows } = await client.query<PriceRow>(
    `SELECT r.id, r.plan_version_id, r."interval", r.amount_cents, r.currency, p.name AS plan_name,
            (v.status = 'published' AND v.valid_from <= $2 AND (v.valid_to IS NULL OR v.valid_to > $2)) AS current
       FROM plan_prices r JOIN plan_versions v ON v.id = r.plan_version_id
       JOIN plans p ON p.id = v.plan_id
      WHERE r.id = $1`,
    [id, now],
  );
  return rows[0] ?? null;
}

const INVOICE = `id, subscription_id, status, price_id, description, amount_cents, currency,
  period_start, period_end, due_at, paid_at, paid_by, simulated, created_at`;

export async function openInvoice(client: Queryable, orgId: string): Promise<InvoiceRow | null> {
  const { rows } = await client.query<InvoiceRow>(
    `SELECT ${INVOICE} FROM invoices WHERE organization_id = $1 AND status = 'open'`,
    [orgId],
  );
  return rows[0] ?? null;
}

export async function getInvoice(
  client: Queryable,
  orgId: string,
  id: string,
): Promise<InvoiceRow | null> {
  const { rows } = await client.query<InvoiceRow>(
    `SELECT ${INVOICE} FROM invoices WHERE organization_id = $1 AND id = $2`,
    [orgId, id],
  );
  return rows[0] ?? null;
}

export async function listInvoices(client: Queryable, orgId: string): Promise<InvoiceRow[]> {
  const { rows } = await client.query<InvoiceRow>(
    `SELECT ${INVOICE} FROM invoices WHERE organization_id = $1
      ORDER BY created_at DESC, id DESC LIMIT 100`,
    [orgId],
  );
  return rows;
}

const CHECKOUT = `id, invoice_id, status, provider, provider_checkout_id, url, expires_at,
  idempotency_key, simulated`;

export async function findCheckout(
  client: Queryable,
  orgId: string,
  by: { id: string } | { key: string } | 'open',
): Promise<CheckoutRow | null> {
  const [where, param] =
    by === 'open'
      ? [`status = 'open'`, null]
      : 'id' in by
        ? ['id = $2', by.id]
        : ['idempotency_key = $2', by.key];
  const { rows } = await client.query<CheckoutRow>(
    `SELECT ${CHECKOUT} FROM checkout_sessions WHERE organization_id = $1 AND ${where}`,
    param === null ? [orgId] : [orgId, param],
  );
  return rows[0] ?? null;
}

export const toPrice = (r: PriceRow): PlanPrice => ({
  id: r.id,
  interval: r.interval,
  amountCents: Number(r.amount_cents),
  currency: r.currency,
});

export const toInvoice = (r: InvoiceRow): Invoice => ({
  id: r.id,
  status: r.status,
  description: r.description,
  amountCents: Number(r.amount_cents),
  currency: r.currency,
  periodStart: r.period_start?.toISOString() ?? null,
  periodEnd: r.period_end?.toISOString() ?? null,
  dueAt: r.due_at.toISOString(),
  paidAt: r.paid_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  simulated: r.simulated,
});

export const toCheckout = (r: CheckoutRow, i: InvoiceRow, now: Date): Checkout => ({
  id: r.id,
  status: r.status === 'open' && r.expires_at && r.expires_at <= now ? 'expired' : r.status,
  invoiceId: r.invoice_id,
  description: i.description,
  amountCents: Number(i.amount_cents),
  currency: i.currency,
  url: r.url,
  expiresAt: r.expires_at?.toISOString() ?? null,
  simulated: r.simulated,
});
