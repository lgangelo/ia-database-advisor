import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@advisor/core';
import { MetricsRegistry, QueueMetrics } from '@advisor/monitoring';
import {
  EMAIL_DLQ,
  EMAIL_QUEUE,
  enqueueEmail,
  FileEmailSender,
  queueOptions,
  type EmailMessage,
  type EmailSender,
} from '@advisor/notifications';
import type { INestApplicationContext } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerApp } from './app';
import { loadWorkerConfig } from './config';
import { deadLetterJobId, type DeadLetterEntry } from './dead-letter';

// Só roda com Redis real (REDIS_URL). Prefixo aleatório: não interfere no worker do compose.
const redisUrl = process.env.REDIS_URL;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 15_000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('tempo esgotado esperando condição');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!redisUrl)('worker de e-mail (Redis real)', { timeout: 20_000 }, () => {
  const prefix = `advtest-${randomBytes(4).toString('hex')}`;
  const logger = createLogger({ name: 'worker-int', level: 'silent' });
  const queue = new Queue(EMAIL_QUEUE, queueOptions(redisUrl!, prefix));
  const dlq = new Queue<DeadLetterEntry>(EMAIL_DLQ, queueOptions(redisUrl!, prefix));
  const slowFinished: string[] = [];
  const registry = new MetricsRegistry();
  const queueMetrics = new QueueMetrics(registry);
  let outbox: string;
  let app: INestApplicationContext | undefined;

  beforeAll(async () => {
    outbox = await mkdtemp(join(tmpdir(), 'advisor-outbox-'));
    const fileSender = new FileEmailSender({ outboxDir: outbox, logger });
    // Sender de teste: "falha@" sempre falha; "lento@" demora (para o teste de shutdown).
    const sender: EmailSender = {
      async send(message: EmailMessage) {
        if (message.to.startsWith('falha@')) throw new Error('provedor indisponível (simulado)');
        if (message.to.startsWith('lento@')) {
          await new Promise((r) => setTimeout(r, 1_500));
          slowFinished.push(message.to);
        }
        await fileSender.send(message);
      },
    };
    const config = loadWorkerConfig({
      REDIS_URL: redisUrl,
      QUEUE_PREFIX: prefix,
      EMAIL_OUTBOX_DIR: outbox,
      LOG_LEVEL: 'silent',
      SHUTDOWN_TIMEOUT_MS: '10000',
    });
    app = await createWorkerApp({ config, logger, emailSender: sender, queueMetrics });
  });

  afterAll(async () => {
    await app?.close();
    for (const q of [queue, dlq]) {
      await q.obliterate({ force: true });
      await q.close();
    }
    await rm(outbox, { recursive: true, force: true });
  });

  it('enfileirar → worker processa → arquivo no outbox', async () => {
    const { jobId } = await enqueueEmail(queue, {
      template: 'email_verification',
      to: 'ana@exemplo.test',
      data: { name: 'Ana', verificationUrl: 'https://app.exemplo.test/verify?token=abc' },
    });
    const files = await waitFor(async () => {
      const f = await readdir(outbox);
      return f.length > 0 ? f : undefined;
    });
    const saved = JSON.parse(await readFile(join(outbox, files[0]!), 'utf8'));
    expect(saved.to).toBe('ana@exemplo.test');
    expect(saved.subject).toBe('Confirme seu e-mail no AI Database Advisor');
    expect(saved.html).toContain('href="https://app.exemplo.test/verify?token=abc"');
    // Link com token: o job concluído sai do Redis na hora (removeOnComplete: true).
    await waitFor(async () => !(await queue.getJob(jobId!)));
  });

  it('job que sempre falha termina na DLQ após esgotar as tentativas', async () => {
    const { jobId } = await enqueueEmail(
      queue,
      {
        template: 'email_verification',
        to: 'falha@exemplo.test',
        data: { name: 'Bia', verificationUrl: 'https://app.exemplo.test/verify?token=def' },
      },
      { attempts: 3, backoff: { type: 'fixed', delay: 50 } }, // rápido para o teste
    );
    const dead = await waitFor(() => dlq.getJob(deadLetterJobId(jobId!)));
    expect(dead.data).toMatchObject({
      originalQueue: EMAIL_QUEUE,
      originalJobId: jobId,
      attemptsMade: 3,
      reason: { message: 'provedor indisponível (simulado)', permanent: false },
    });
    // A DLQ guarda só o template: sem destinatário nem link com token.
    expect(dead.data.data).toEqual({ template: 'email_verification' });
    expect(JSON.stringify(dead.data)).not.toContain('token=def');
    expect(JSON.stringify(dead.data)).not.toContain('falha@exemplo.test');
    // E o job falho também sai da fila original (removeOnFail: true).
    await waitFor(async () => !(await queue.getJob(jobId!)));
  });

  it('payload inválido vai direto para a DLQ, sem novas tentativas', async () => {
    // Adicionado sem enqueueEmail para simular um produtor fora do contrato.
    const job = await queue.add('email_verification', { template: 'x', to: 'y' }, { attempts: 5 });
    const dead = await waitFor(() => dlq.getJob(deadLetterJobId(job.id!)));
    expect(dead.data.reason).toMatchObject({ code: 'email_job_invalid', permanent: true });
    expect(dead.data.attemptsMade).toBe(1);
    await waitFor(async () => (await queue.getJobState(job.id!)) === 'failed');
  });

  it('métricas: backlog lido do Redis, jobs concluídos, falhas e DLQ contados', async () => {
    const text = await registry.collect((err) => {
      throw err;
    });
    expect(text).toMatch(/advisor_queue_jobs\{queue="notifications\.email",state="waiting"\} \d+/);
    expect(text).toMatch(
      /advisor_queue_jobs\{queue="notifications\.email\.dlq",state="waiting"\} [1-9]/,
    );
    expect(text).toMatch(
      /advisor_queue_jobs_processed_total\{queue="notifications\.email",outcome="completed"\} [1-9]/,
    );
    expect(text).toMatch(
      /advisor_queue_job_duration_seconds_count\{queue="notifications\.email",outcome="completed"\} [1-9]/,
    );
    expect(text).toContain('advisor_queue_dead_lettered_total{queue="notifications.email"} 2');
  });

  it('shutdown conclui o job em andamento antes de encerrar', async () => {
    const { jobId } = await enqueueEmail(queue, {
      template: 'email_verification',
      to: 'lento@exemplo.test',
      data: { name: 'Caio', verificationUrl: 'https://app.exemplo.test/verify?token=ghi' },
    });
    await waitFor(async () => (await queue.getJobState(jobId!)) === 'active');
    // Mesmo caminho do SIGTERM/SIGINT (enableShutdownHooks chama app.close()).
    await app!.close();
    app = undefined;
    expect(slowFinished).toContain('lento@exemplo.test');
    // Concluído e já removido (removeOnComplete: true); se tivesse sido interrompido, estaria na fila.
    expect(await queue.getJob(jobId!)).toBeFalsy();
  });
});
