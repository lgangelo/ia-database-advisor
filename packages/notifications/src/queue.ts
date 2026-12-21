import { AppError } from '@advisor/core';
import { EMAIL_QUEUE, emailJobSchema, type EmailJob, type EmailTemplate } from '@advisor/contracts';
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
 * Templates cujo payload leva um link com token de uso único (verificação, redefinição de senha,
 * convite). O job só existe no Redis enquanto é processado: concluído ou falho de vez, sai na
 * hora. Na DLQ fica só o id do job e o template (`emailDeadLetterData`).
 */
export const LINK_TOKEN_TEMPLATES: ReadonlySet<EmailTemplate> = new Set<EmailTemplate>([
  'email_verification',
  'organization_invitation',
  'password_reset',
]);

/** Opções de enfileiramento do template: links com token não ficam guardados no Redis. */
export function emailJobOptions(template: EmailTemplate): JobsOptions {
  return LINK_TOKEN_TEMPLATES.has(template)
    ? { ...EMAIL_JOB_OPTIONS, removeOnComplete: true, removeOnFail: true }
    : { ...EMAIL_JOB_OPTIONS };
}

/**
 * O que a DLQ guarda de um job de e-mail: só o template. Destinatário e dados (com o link e seu
 * token) ficam de fora; o id do job original já vai na própria entrada.
 */
export function emailDeadLetterData(data: unknown): { template: string | undefined } {
  const template = (data as { template?: unknown } | null)?.template;
  return { template: typeof template === 'string' ? template : undefined };
}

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
    ...emailJobOptions(parsed.data.template),
    ...opts,
  });
  return { jobId: added.id, job: parsed.data };
}
