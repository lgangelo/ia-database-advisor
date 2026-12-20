import { AppError } from '@advisor/core';
import { EMAIL_QUEUE, emailJobSchema, type EmailJob } from '@advisor/contracts';
import type { JobsOptions, QueueOptions } from 'bullmq';

export { EMAIL_QUEUE };

/** Fila de mensagens mortas: jobs de e-mail que esgotaram as tentativas ou são inválidos. */
export const EMAIL_DLQ = `${EMAIL_QUEUE}.dlq`;

/** Prefixo das chaves do BullMQ no Redis (API_CONTRACTS §3: chaves prefixadas `adv:`). */
export const QUEUE_PREFIX = 'adv';

/** Política padrão de retry dos e-mails: 5 tentativas com backoff exponencial (2s, 4s, 8s, 16s). */
export const EMAIL_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
  // Jobs concluídos saem do Redis em 1 dia (o payload tem e-mail do destinatário).
  removeOnComplete: { age: 24 * 3600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} as const satisfies JobsOptions;

/**
 * Opções de conexão do BullMQ a partir de REDIS_URL. Produtores (api) e consumidores (worker)
 * devem usar a mesma função para concordar no prefixo.
 * `maxRetriesPerRequest: null` é exigido pelo BullMQ para workers (comandos bloqueantes).
 * `prefix` só muda em testes de integração (isolar do worker do compose no mesmo Redis).
 */
export function queueOptions(
  redisUrl: string,
  prefix: string = QUEUE_PREFIX,
): QueueOptions & {
  connection: { url: string; maxRetriesPerRequest: null };
} {
  return { connection: { url: redisUrl, maxRetriesPerRequest: null }, prefix };
}

/** O mínimo de uma fila BullMQ que `enqueueEmail` usa (facilita testes sem Redis). */
export interface EmailQueue {
  add(name: string, data: EmailJob, opts?: JobsOptions): Promise<{ id?: string | undefined }>;
}

/**
 * Valida o job contra o contrato e enfileira em `notifications.email`.
 * Job inválido nunca chega ao Redis: lança `AppError` de validação (sem ecoar os valores,
 * que contêm e-mail e links assinados).
 */
export async function enqueueEmail(
  queue: EmailQueue,
  job: unknown,
  opts: JobsOptions = {},
): Promise<{ jobId: string | undefined; job: EmailJob }> {
  const parsed = emailJobSchema.safeParse(job);
  if (!parsed.success) {
    throw new AppError('validation', 'email_job_invalid', 'Job de e-mail inválido', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
    });
  }
  const added = await queue.add(parsed.data.template, parsed.data, {
    ...EMAIL_JOB_OPTIONS,
    ...opts,
  });
  return { jobId: added.id, job: parsed.data };
}
