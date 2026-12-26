import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError, type Clock, systemClock } from '@advisor/core';
import {
  type CreateCheckoutInput,
  type PaymentEvent,
  paymentEventSchema,
  type PaymentProvider,
  type ProviderCheckout,
  type ProviderSubscription,
} from './provider';

export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';
const TOLERANCE_SEC = 300;
const CHECKOUT_TTL_MS = 60 * 60 * 1000;

const invalid = () =>
  new AppError('unauthenticated', 'WEBHOOK_SIGNATURE_INVALID', 'Assinatura do webhook inválida.');

/**
 * Provedor de simulação: nenhum dinheiro circula e nada sai da rede. Serve para exercitar o ciclo
 * inteiro pelo mesmo caminho do gateway real (webhook assinado → evento → assinatura). O segredo é
 * sorteado a cada partida, então só o próprio processo consegue assinar um evento.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly simulated = true;
  private readonly cancelled = new Set<string>();

  constructor(
    private readonly secret: string = randomBytes(32).toString('hex'),
    private readonly clock: Clock = systemClock,
  ) {}

  async createCustomer(input: { organizationId: string }) {
    return { providerCustomerId: `fake_cus_${input.organizationId}` };
  }

  async createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout> {
    return {
      providerCheckoutId: `fake_chk_${input.reference}`,
      url: null,
      expiresAt: new Date(this.clock.now().getTime() + CHECKOUT_TTL_MS),
    };
  }

  async getSubscription(id: string): Promise<ProviderSubscription> {
    return {
      providerSubscriptionId: id,
      status: this.cancelled.has(id) ? 'cancelled' : 'active',
    };
  }

  async cancelSubscription(id: string): Promise<void> {
    this.cancelled.add(id);
  }

  async refundPayment(): Promise<void> {}

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): PaymentEvent {
    const header = headers[FAKE_SIGNATURE_HEADER];
    const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(typeof header === 'string' ? header : '');
    if (!m) throw invalid();
    const age = Math.abs(this.clock.now().getTime() / 1000 - Number(m[1]));
    if (age > TOLERANCE_SEC) throw invalid();
    const expected = this.mac(m[1]!, rawBody);
    if (!timingSafeEqual(expected, Buffer.from(m[2]!, 'hex'))) throw invalid();
    return paymentEventSchema.parse(JSON.parse(rawBody.toString('utf8')));
  }

  /** O que o gateway mandaria: corpo e cabeçalho assinados. */
  sign(event: PaymentEvent): { body: Buffer; headers: Record<string, string> } {
    const body = Buffer.from(JSON.stringify(event));
    const t = String(Math.floor(this.clock.now().getTime() / 1000));
    return {
      body,
      headers: { [FAKE_SIGNATURE_HEADER]: `t=${t},v1=${this.mac(t, body).toString('hex')}` },
    };
  }

  private mac(t: string, body: Buffer): Buffer {
    return createHmac('sha256', this.secret).update(`${t}.`).update(body).digest();
  }
}
