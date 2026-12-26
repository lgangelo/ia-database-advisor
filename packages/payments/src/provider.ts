import { z } from 'zod';

/**
 * O que a plataforma entende de um webhook, seja qual for o provedor. `reference` é o id da NOSSA
 * contratação (checkout), mandado ao provedor na criação: é por ele que se acha a organização.
 * Só ids, valor e situação: dado pessoal ou de cartão nunca entra aqui.
 */
export const paymentEventSchema = z.strictObject({
  eventId: z.string().min(1).max(200),
  type: z.enum([
    'payment.pending',
    'payment.confirmed',
    'payment.failed',
    'payment.expired',
    'payment.refunded',
    'payment.charged_back',
  ]),
  reference: z.string().uuid(),
  paymentId: z.string().min(1).max(200),
  method: z.enum(['pix', 'card']).nullable(),
  amountCents: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type PaymentEvent = z.infer<typeof paymentEventSchema>;

export interface CreateCheckoutInput {
  /** Id do nosso checkout; repetir a chamada com a mesma referência não cria outra cobrança. */
  reference: string;
  providerCustomerId: string;
  description: string;
  amountCents: number;
  currency: string;
  /** Para onde o provedor devolve a pessoa. Voltar não ativa nada: só o webhook confirma. */
  returnUrl: string;
}

export interface ProviderCheckout {
  providerCheckoutId: string;
  url: string | null;
  expiresAt: Date | null;
}

export interface ProviderSubscription {
  providerSubscriptionId: string;
  status: 'active' | 'cancelled';
}

/**
 * Porta do gateway (PRODUCT §15.3). O provedor processa pagamentos; quem decide a situação da
 * assinatura é o billing. O gateway real ainda não foi escolhido (P-02): só existe a simulação.
 */
export interface PaymentProvider {
  readonly name: string;
  /** Verdadeiro quando nenhum dinheiro circula; a interface precisa dizer isso. */
  readonly simulated: boolean;
  createCustomer(input: { organizationId: string }): Promise<{ providerCustomerId: string }>;
  createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout>;
  getSubscription(providerSubscriptionId: string): Promise<ProviderSubscription | null>;
  cancelSubscription(providerSubscriptionId: string): Promise<void>;
  refundPayment(input: { providerPaymentId: string; amountCents: number }): Promise<void>;
  /** Confere a assinatura sobre os bytes recebidos e traduz. Inválida: `WEBHOOK_SIGNATURE_INVALID`. */
  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): PaymentEvent;
}
