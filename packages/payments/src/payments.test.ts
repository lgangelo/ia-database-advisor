import { FixedClock, newId } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import { FAKE_SIGNATURE_HEADER, FakePaymentProvider, type PaymentEvent } from './index';

const event: PaymentEvent = {
  eventId: 'evt_1',
  type: 'payment.confirmed',
  reference: newId(),
  paymentId: 'pay_1',
  method: 'pix',
  amountCents: 100,
  currency: 'BRL',
};

describe('provedor de simulação', () => {
  const clock = new FixedClock('2026-12-26T12:00:00Z');
  const provider = new FakePaymentProvider('segredo', clock);

  it('se declara simulado e aceita o próprio evento assinado', () => {
    expect(provider.simulated).toBe(true);
    const { body, headers } = provider.sign(event);
    expect(provider.verifyWebhook(body, headers)).toEqual(event);
  });

  it('recusa corpo alterado, outro segredo, cabeçalho ausente e assinatura vencida', () => {
    const code = { code: 'WEBHOOK_SIGNATURE_INVALID', kind: 'unauthenticated' };
    const { body, headers } = provider.sign(event);
    const adulterado = Buffer.from(body.toString().replace('100', '1'));
    const fails = (b: Buffer, h: Record<string, string>, p = provider) => {
      let err: unknown;
      try {
        p.verifyWebhook(b, h);
      } catch (e) {
        err = e;
      }
      expect(err).toMatchObject(code);
    };
    fails(adulterado, headers);
    fails(body, headers, new FakePaymentProvider('outro', clock));
    fails(body, {});
    fails(body, { [FAKE_SIGNATURE_HEADER]: 't=1,v1=zz' });
    clock.advance(301_000);
    fails(body, headers);
  });

  it('a mesma referência devolve a mesma contratação', async () => {
    const input = {
      reference: newId(),
      providerCustomerId: 'c',
      description: 'x',
      amountCents: 1,
      currency: 'BRL',
      returnUrl: 'http://app.localhost',
    };
    expect((await provider.createCheckout(input)).providerCheckoutId).toBe(
      (await provider.createCheckout(input)).providerCheckoutId,
    );
  });
});
