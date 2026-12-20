import { renderEmail } from '@advisor/notifications';
import { describe, expect, it } from 'vitest';
import { QueueEmailOutbox } from './queue-email-outbox';

describe('QueueEmailOutbox', () => {
  it('valida e enfileira o job de verificação', async () => {
    const added: unknown[] = [];
    const outbox = new QueueEmailOutbox({
      add: async (_n, data) => (added.push(data), { id: '1' }),
    });
    await outbox.enqueue({
      template: 'email_verification',
      to: 'ana@x.com',
      locale: 'pt-BR',
      data: { name: 'Ana', verificationUrl: 'http://app.localhost/verificar-email?token=abc' },
    });
    expect(added).toHaveLength(1);
    // O worker consegue renderizar exatamente o que a API enfileirou.
    expect(() => renderEmail(added[0] as never)).not.toThrow();
  });
});
