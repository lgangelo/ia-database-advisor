import type { Logger } from '@advisor/core';
import type { QueueMetrics } from '@advisor/monitoring';
import {
  EMAIL_DLQ,
  EMAIL_QUEUE,
  emailDeadLetterData,
  queueOptions,
  type EmailSender,
} from '@advisor/notifications';
import {
  Inject,
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import type { WorkerConfig } from '../config';
import { withDeadLetter, type DeadLetterEntry } from '../dead-letter';
import { EMAIL_SENDER, LOGGER, QUEUE_METRICS, WORKER_CONFIG } from '../tokens';
import { processEmailJob } from './email.processor';

/** Consumidor da fila `notifications.email`, com DLQ, métricas e encerramento gracioso. */
@Injectable()
export class EmailWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  private worker: Worker | undefined;
  private dlq: Queue<DeadLetterEntry> | undefined;
  /** Só para ler o backlog da fila principal (métricas); não produz nem consome jobs. */
  private queue: Queue | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
    @Inject(EMAIL_SENDER) private readonly sender: EmailSender,
    @Inject(QUEUE_METRICS) private readonly metrics: QueueMetrics,
  ) {
    this.logger = logger.child({ queue: EMAIL_QUEUE });
  }

  async onApplicationBootstrap(): Promise<void> {
    const options = queueOptions(this.config.REDIS_URL, this.config.QUEUE_PREFIX);
    this.dlq = new Queue<DeadLetterEntry>(EMAIL_DLQ, options);
    this.dlq.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'erro na conexão da DLQ'),
    );

    this.queue = new Queue(EMAIL_QUEUE, options);
    this.queue.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'erro na conexão da fila'),
    );
    this.metrics.watch(this.queue);
    this.metrics.watch(this.dlq);

    const processor = withDeadLetter((job) => processEmailJob(job.data, this.sender), {
      queueName: EMAIL_QUEUE,
      dlq: this.dlq,
      logger: this.logger,
      // Sem destinatário nem link com token na DLQ: só o template (e o id do job, na entrada).
      entryData: emailDeadLetterData,
      onDeadLettered: () => this.metrics.jobDeadLettered(EMAIL_QUEUE),
    });

    this.worker = new Worker(EMAIL_QUEUE, (job: Job) => processor(job), {
      ...options,
      concurrency: this.config.EMAIL_WORKER_CONCURRENCY,
    });
    this.worker.on('completed', (job) => {
      this.metrics.jobFinished(EMAIL_QUEUE, 'completed', job);
      this.logger.info({ jobId: job.id }, 'e-mail processado');
    });
    this.worker.on('failed', (job, err) => {
      this.metrics.jobFinished(EMAIL_QUEUE, 'failed', job);
      this.logger.warn(
        { jobId: job?.id, attemptsMade: job?.attemptsMade, err: { message: err.message } },
        'falha ao processar e-mail',
      );
    });
    // Sem este listener, um erro de conexão derrubaria o processo.
    this.worker.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'erro no worker'),
    );
    await this.worker.waitUntilReady();
    this.logger.info({ concurrency: this.config.EMAIL_WORKER_CONCURRENCY }, 'consumidor iniciado');
  }

  /**
   * Para de pegar jobs novos e espera o job em andamento terminar (Worker.close()).
   * Se passar de SHUTDOWN_TIMEOUT_MS, força o fechamento; o BullMQ devolve o job à fila
   * quando o lock expirar (detecção de job "stalled").
   */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.logger.info({ signal }, 'encerrando: aguardando jobs em andamento');
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.config.SHUTDOWN_TIMEOUT_MS);
    });
    const result = await Promise.race([worker.close().then(() => 'closed' as const), timedOut]);
    clearTimeout(timer);
    if (result === 'timeout') {
      this.logger.warn(
        { timeoutMs: this.config.SHUTDOWN_TIMEOUT_MS },
        'tempo de shutdown esgotado; fechando à força',
      );
      await worker.close(true);
    }
    this.logger.info('consumidor encerrado');
  }

  async onApplicationShutdown(): Promise<void> {
    for (const q of [this.queue, this.dlq]) if (q) this.metrics.unwatch(q);
    await Promise.all([this.dlq?.close(), this.queue?.close()]);
  }
}
