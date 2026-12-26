import { randomBytes } from 'node:crypto';
import type { EmailJob } from '@advisor/contracts';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMAIL_QUEUE, enqueueEmail, queueOptions } from './index';

// Só roda com Redis real (REDIS_URL). Prefixo aleatório: não interfere no worker do compose.
const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)('enqueueEmail (Redis real)', () => {
  const prefix = `advtest-${randomBytes(4).toString('hex')}`;
  let queue: Queue<EmailJob>;

  // No beforeAll: o corpo do describe roda mesmo quando ele é pulado, e abriria conexão sem Redis.
  beforeAll(() => {
    queue = new Queue<EmailJob>(EMAIL_QUEUE, queueOptions(redisUrl!, prefix));
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('enfileira o job validado com a política de retry', async () => {
    const { jobId } = await enqueueEmail(queue, {
      template: 'email_verification',
      to: 'ana@exemplo.test',
      data: { name: 'Ana', verificationUrl: 'https://app.exemplo.test/verify?token=abc' },
    });
    const job = await queue.getJob(jobId!);
    expect(job?.name).toBe('email_verification');
    expect(job?.data).toMatchObject({ to: 'ana@exemplo.test', locale: 'pt-BR' });
    expect(job?.opts.attempts).toBe(5);
    expect(job?.opts.backoff).toMatchObject({ type: 'exponential' });
  });

  it('job inválido não chega ao Redis', async () => {
    const before = await queue.count();
    await expect(enqueueEmail(queue, { template: 'email_verification', to: 'x' })).rejects.toThrow(
      'Job de e-mail inválido',
    );
    expect(await queue.count()).toBe(before);
  });
});
