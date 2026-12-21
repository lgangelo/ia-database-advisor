import { isAppError, systemClock, type Clock, type Logger } from '@advisor/core';
import { UnrecoverableError } from 'bullmq';

/** O que o roteamento para a DLQ precisa saber de um job (subconjunto do Job do BullMQ). */
export interface JobLike<T = unknown> {
  id?: string | undefined;
  name: string;
  data: T;
  /** Tentativas que já falharam ANTES da execução atual. */
  attemptsMade: number;
  opts: { attempts?: number | undefined };
}

/** Entrada gravada na fila `<fila>.dlq`. */
export interface DeadLetterEntry {
  originalQueue: string;
  originalJobId: string | undefined;
  name: string;
  data: unknown;
  attemptsMade: number;
  reason: { code: string | undefined; message: string; permanent: boolean };
  failedAt: string;
}

/** Destino mínimo para mensagens mortas (uma Queue do BullMQ, ou um fake nos testes). */
export interface DeadLetterQueue {
  add(name: string, data: DeadLetterEntry, opts?: { jobId?: string }): Promise<unknown>;
}

/** Falha que não adianta repetir: payload inválido, dados de template ausentes etc. */
export function isPermanentFailure(err: unknown): boolean {
  return err instanceof UnrecoverableError || (isAppError(err) && err.kind === 'validation');
}

/** Decide se a falha da execução atual encerra o job (e portanto vai para a DLQ). */
export function shouldDeadLetter(job: Pick<JobLike, 'attemptsMade' | 'opts'>, err: unknown) {
  const attempts = Math.max(1, job.opts.attempts ?? 1);
  return isPermanentFailure(err) || job.attemptsMade + 1 >= attempts;
}

export function deadLetterEntry(
  queueName: string,
  job: JobLike,
  err: unknown,
  clock: Clock = systemClock,
): DeadLetterEntry {
  return {
    originalQueue: queueName,
    originalJobId: job.id,
    name: job.name,
    data: job.data,
    attemptsMade: job.attemptsMade + 1,
    reason: {
      code: isAppError(err) ? err.code : undefined,
      message: err instanceof Error ? err.message : String(err),
      permanent: isPermanentFailure(err),
    },
    failedAt: clock.now().toISOString(),
  };
}

/**
 * jobId da entrada na DLQ. O BullMQ recusa id customizado numérico ("Custom Id cannot be
 * integers") e com ":"; os ids automáticos da fila original são numéricos, então prefixamos.
 * Determinístico: regravar o mesmo job não duplica a entrada.
 */
export function deadLetterJobId(originalJobId: string): string {
  return `dead-${originalJobId}`;
}

export interface DeadLetterOptions<T = unknown> {
  queueName: string;
  dlq: DeadLetterQueue;
  logger: Logger;
  clock?: Clock;
  /**
   * O que a DLQ guarda do payload. Padrão: tudo. A fila de e-mail guarda só o template, porque
   * o payload tem destinatário e link com token.
   */
  entryData?: (data: T) => unknown;
  /** Chamado depois de o job entrar na DLQ (métrica `advisor_queue_dead_lettered_total`). */
  onDeadLettered?: () => void;
}

/**
 * Envolve um processor: se a execução atual é a última (tentativas esgotadas ou falha
 * permanente), grava o job na DLQ ANTES de o BullMQ marcá-lo como falho — assim um crash
 * entre as duas etapas não perde o job. O jobId na DLQ é o do job original, então gravar
 * duas vezes (job reprocessado após crash) não duplica.
 * Falhas permanentes são relançadas como `UnrecoverableError` para o BullMQ não repetir.
 */
export function withDeadLetter<T, R>(
  handler: (job: JobLike<T>) => Promise<R>,
  opts: DeadLetterOptions<T>,
): (job: JobLike<T>) => Promise<R> {
  return async (job) => {
    try {
      return await handler(job);
    } catch (err) {
      if (!shouldDeadLetter(job, err)) throw err;
      const entry = deadLetterEntry(opts.queueName, job, err, opts.clock);
      if (opts.entryData) entry.data = opts.entryData(job.data);
      try {
        await opts.dlq.add(job.name, entry, job.id ? { jobId: deadLetterJobId(job.id) } : {});
      } catch (dlqErr) {
        // Não mascara a falha original; o job segue o fluxo normal de falha do BullMQ.
        opts.logger.error(
          {
            queue: opts.queueName,
            jobId: job.id,
            err: { message: dlqErr instanceof Error ? dlqErr.message : String(dlqErr) },
          },
          'falha ao gravar na DLQ',
        );
        throw err;
      }
      opts.onDeadLettered?.();
      opts.logger.error(
        {
          queue: opts.queueName,
          jobId: job.id,
          attempts: entry.attemptsMade,
          reason: entry.reason,
        },
        'job movido para a DLQ',
      );
      if (isPermanentFailure(err) && !(err instanceof UnrecoverableError)) {
        throw new UnrecoverableError(entry.reason.message);
      }
      throw err;
    }
  };
}
