import { z } from 'zod';
import { FEATURE_KEYS, LIMIT_KEYS } from '../entitlements';

/**
 * Estados da assinatura (PRODUCT §15.4). "Reativado" não é um estado: é a volta para ACTIVE.
 * A tabela de passagens fica em `packages/billing/src/states.ts`.
 */
export const subscriptionStatusSchema = z.enum([
  'PENDING',
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'SUSPENDED',
  'CANCELLED',
  'EXPIRED',
]);
export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;

export const billingIntervalSchema = z.enum(['month', 'year']);
export type BillingInterval = z.infer<typeof billingIntervalSchema>;

/** `pilot`: política piloto; `full`: o que o plano dá; `read_only`: consulta, sem coleta nem cadastro. */
export const billingAccessLevelSchema = z.enum(['pilot', 'full', 'read_only']);
export type BillingAccessLevel = z.infer<typeof billingAccessLevelSchema>;

export const planPriceSchema = z.object({
  id: z.string().uuid(),
  interval: billingIntervalSchema,
  amountCents: z.number().int().positive(),
  currency: z.string().length(3),
});
export type PlanPrice = z.infer<typeof planPriceSchema>;

/** Plano vigente. Sem preços = contratação só falando com a equipe. `null` em um limite = sem limite. */
export const planSchema = z.object({
  code: z.string(),
  name: z.string(),
  description: z.string(),
  versionId: z.string().uuid(),
  version: z.number().int(),
  features: z.record(z.string(), z.boolean()),
  limits: z.record(z.string(), z.number().int().nullable()),
  prices: z.array(planPriceSchema),
});
export type Plan = z.infer<typeof planSchema>;

export const listPlansResponseSchema = z.object({ items: z.array(planSchema) });
export type ListPlansResponse = z.infer<typeof listPlansResponseSchema>;

/** O que todo membro pode saber: a situação do acesso, sem valores. */
export const billingAccessSchema = z.object({
  access: billingAccessLevelSchema,
  status: subscriptionStatusSchema.nullable(),
  /** Fim do teste, ou do período pago quando o cancelamento está agendado. */
  endsAt: z.string().nullable(),
});
export type BillingAccess = z.infer<typeof billingAccessSchema>;

export const invoiceStatusSchema = z.enum(['open', 'paid', 'void']);
export const invoiceSchema = z.object({
  id: z.string().uuid(),
  status: invoiceStatusSchema,
  description: z.string(),
  amountCents: z.number().int(),
  currency: z.string(),
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
  dueAt: z.string(),
  paidAt: z.string().nullable(),
  createdAt: z.string(),
  /** Gerada com o provedor de simulação: nenhuma cobrança real existe. */
  simulated: z.boolean(),
});
export type Invoice = z.infer<typeof invoiceSchema>;

export const listInvoicesResponseSchema = z.object({ items: z.array(invoiceSchema) });
export type ListInvoicesResponse = z.infer<typeof listInvoicesResponseSchema>;

const contractedPlanSchema = z.object({
  name: z.string(),
  price: planPriceSchema.nullable(),
});

export const subscriptionSchema = z.object({
  id: z.string().uuid(),
  status: subscriptionStatusSchema,
  plan: contractedPlanSchema.nullable(),
  /** Troca que passa a valer na próxima fatura. */
  pendingPlan: contractedPlanSchema.nullable(),
  trialEndsAt: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** Em atraso: quando o acesso é suspenso; `null` = prazo ainda não definido. */
  suspendsAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  simulated: z.boolean(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;

export const checkoutStatusSchema = z.enum(['open', 'completed', 'expired', 'cancelled']);
export const checkoutSchema = z.object({
  id: z.string().uuid(),
  status: checkoutStatusSchema,
  invoiceId: z.string().uuid(),
  description: z.string(),
  amountCents: z.number().int(),
  currency: z.string(),
  /** Página de pagamento do provedor; `null` na simulação. */
  url: z.string().nullable(),
  expiresAt: z.string().nullable(),
  simulated: z.boolean(),
});
export type Checkout = z.infer<typeof checkoutSchema>;

export const billingOverviewSchema = z.object({
  access: billingAccessLevelSchema,
  /** `null` = organização piloto, sem assinatura. */
  subscription: subscriptionSchema.nullable(),
  openInvoice: invoiceSchema.nullable(),
  openCheckout: checkoutSchema.nullable(),
  /** Contratação pelo app: desligada até haver provedor de pagamento (P-02). */
  checkout: z.object({ available: z.boolean(), simulated: z.boolean() }),
});
export type BillingOverview = z.infer<typeof billingOverviewSchema>;

export const billingEntitlementsSchema = z.object({
  readOnly: z.boolean(),
  features: z.record(z.string(), z.boolean()),
  limits: z.record(z.string(), z.number().int().nullable()),
});
export type BillingEntitlements = z.infer<typeof billingEntitlementsSchema>;

/** Contratar um preço do catálogo ou pagar uma fatura em aberto. Exige `Idempotency-Key`. */
export const startCheckoutRequestSchema = z.union([
  z.strictObject({ priceId: z.string().uuid() }),
  z.strictObject({ invoiceId: z.string().uuid() }),
]);
export type StartCheckoutRequest = z.infer<typeof startCheckoutRequestSchema>;

export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);

export const simulatePaymentRequestSchema = z.strictObject({
  outcome: z.enum(['confirmed', 'failed', 'expired']),
});
export type SimulatePaymentRequest = z.infer<typeof simulatePaymentRequestSchema>;

export const cancelSubscriptionRequestSchema = z.strictObject({
  when: z.enum(['period_end', 'now']),
});
export type CancelSubscriptionRequest = z.infer<typeof cancelSubscriptionRequestSchema>;

/** `null` desfaz a troca agendada. */
export const changePlanRequestSchema = z.strictObject({ priceId: z.string().uuid().nullable() });
export type ChangePlanRequest = z.infer<typeof changePlanRequestSchema>;

export const webhookAcceptedSchema = z.object({ received: z.literal(true) });

/**
 * Arquivo do catálogo (importado por `advisor-catalog`, com o papel de migração). Uma versão
 * publicada nunca muda: alterar preço ou limite é publicar outra versão, e quem já contratou
 * continua na dele.
 */
const code = z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/);
export const catalogFileSchema = z.strictObject({
  plans: z
    .array(
      z
        .strictObject({
          code,
          name: z.string().trim().min(1).max(60),
          description: z.string().trim().max(300).default(''),
          version: z.number().int().positive(),
          /** Presente só no plano de teste. */
          trialDays: z.number().int().min(1).max(90).optional(),
          /** Dias em atraso antes de suspender. Ausente = nunca suspende sozinho (P-06). */
          graceDays: z.number().int().min(0).max(90).optional(),
          /** Dias antes do vencimento em que a fatura da renovação é emitida. */
          invoiceLeadDays: z.number().int().min(0).max(27).default(0),
          features: z.strictObject(
            Object.fromEntries(FEATURE_KEYS.map((k) => [k, z.boolean()])) as Record<
              (typeof FEATURE_KEYS)[number],
              z.ZodBoolean
            >,
          ),
          limits: z.strictObject(
            Object.fromEntries(
              LIMIT_KEYS.map((k) => [k, z.number().int().min(0).nullable()]),
            ) as Record<(typeof LIMIT_KEYS)[number], z.ZodNullable<z.ZodNumber>>,
          ),
          prices: z
            .array(
              z.strictObject({
                interval: billingIntervalSchema,
                amountCents: z.number().int().positive(),
                currency: z.string().regex(/^[A-Z]{3}$/),
              }),
            )
            .default([]),
        })
        .refine((p) => p.trialDays === undefined || p.prices.length === 0, {
          message: 'plano de teste não tem preço',
        }),
    )
    .min(1),
});
export type CatalogFile = z.infer<typeof catalogFileSchema>;
