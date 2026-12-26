import { DIAGNOSTICS_QUEUE, type DiagnosticsJob, diagnosticsJobSchema } from '@advisor/contracts';
import type { Logger } from '@advisor/core';
import { createPool } from '@advisor/database';
import { DEFAULT_RULE_SET, DiagnosticsEvaluator } from '@advisor/diagnostics';
import type { QueueMetrics } from '@advisor/monitoring';
import { queueOptions } from '@advisor/notifications';
import { MetricsQueryService, VictoriaMetricsReader } from '@advisor/telemetry';
import {
  Inject,
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { LOGGER, QUEUE_METRICS, WORKER_CONFIG } from '../tokens';
import { scheduleEvaluations } from './diagnostics.schedule';

/** Erros do PostgreSQL que indicam migration ainda não aplicada (função/tabela inexistente). */
const PENDING_MIGRATION_CODES = new Set(['42883', '3F000', '42P01']);

/**
 * Avaliação contínua dos diagnósticos (Sprint 6): a cada DIAGNOSTICS_INTERVAL_MS, agenda um job
 * por banco na fila `diagnostics.evaluate`; o consumidor lê as séries pelo MetricsQueryService,
 * roda o rule engine e grava os achados com o ciclo de vida (packages/diagnostics).
 * Sem DATABASE_URL ou VICTORIAMETRICS_URL fica desligado, com aviso (não finge que avalia).
 */
@Injectable()
export class DiagnosticsWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  private pool: pg.Pool | undefined;
  private queue: Queue<DiagnosticsJob> | undefined;
  private worker: Worker | undefined;
  private timer: NodeJS.Timeout | undefined;
  private scheduling: Promise<void> | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
    @Inject(QUEUE_METRICS) private readonly metrics: QueueMetrics,
  ) {
    this.logger = logger.child({ queue: DIAGNOSTICS_QUEUE });
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.DATABASE_URL || !this.config.VICTORIAMETRICS_URL) {
      this.logger.warn(
        'DATABASE_URL ou VICTORIAMETRICS_URL ausente: avaliação de diagnósticos desligada',
      );
      return;
    }
    this.pool = createPool({
      connectionString: this.config.DATABASE_URL,
      max: this.config.DIAGNOSTICS_CONCURRENCY + 1,
      applicationName: 'advisor-worker-diagnostics',
    });
    const evaluator = new DiagnosticsEvaluator({
      pool: this.pool,
      metrics: new MetricsQueryService({
        pool: this.pool,
        reader: new VictoriaMetricsReader(this.config.VICTORIAMETRICS_URL),
      }),
      ruleSet: DEFAULT_RULE_SET,
      graceFrom: Date.now(),
      logger: this.logger,
    });

    const options = queueOptions(this.config.REDIS_URL, this.config.QUEUE_PREFIX);
    this.queue = new Queue<DiagnosticsJob>(DIAGNOSTICS_QUEUE, options);
    this.queue.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'erro na conexão da fila'),
    );
    this.metrics.watch(this.queue);

    this.worker = new Worker(
      DIAGNOSTICS_QUEUE,
      async (job: Job) => {
        const parsed = diagnosticsJobSchema.safeParse(job.data);
        if (!parsed.success) throw new UnrecoverableError('job de diagnóstico fora do contrato');
        if (parsed.data.ruleSetVersion !== DEFAULT_RULE_SET.version) {
          // Job agendado por um worker de outra versão (deploy em andamento): a próxima rodada agenda de novo.
          return { status: 'skipped', reason: 'versão do conjunto de regras diferente' };
        }
        return evaluator.evaluateInstance(
          parsed.data.orgId,
          parsed.data.instanceId,
          Date.parse(parsed.data.windowEnd),
        );
      },
      { ...options, concurrency: this.config.DIAGNOSTICS_CONCURRENCY },
    );
    this.worker.on('completed', (job) =>
      this.metrics.jobFinished(DIAGNOSTICS_QUEUE, 'completed', job),
    );
    this.worker.on('failed', (job, err) => {
      this.metrics.jobFinished(DIAGNOSTICS_QUEUE, 'failed', job);
      this.logger.warn(
        { jobId: job?.id, attemptsMade: job?.attemptsMade, err: { message: err.message } },
        'falha ao avaliar diagnóstico',
      );
    });
    this.worker.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'erro no worker de diagnósticos'),
    );
    await this.worker.waitUntilReady();

    void this.scheduleOnce();
    this.timer = setInterval(() => void this.scheduleOnce(), this.config.DIAGNOSTICS_INTERVAL_MS);
    this.timer.unref();
    this.logger.info(
      {
        intervalMs: this.config.DIAGNOSTICS_INTERVAL_MS,
        concurrency: this.config.DIAGNOSTICS_CONCURRENCY,
        ruleSetVersion: DEFAULT_RULE_SET.version,
      },
      'avaliação de diagnósticos iniciada',
    );
  }

  /** Uma rodada por vez neste processo; erro é registrado e a próxima rodada tenta de novo. */
  scheduleOnce(): Promise<void> {
    if (!this.pool || !this.queue) return Promise.resolve();
    const pool = this.pool;
    const queue = this.queue;
    this.scheduling ??= scheduleEvaluations(pool, queue, {
      nowMs: Date.now(),
      intervalMs: this.config.DIAGNOSTICS_INTERVAL_MS,
      lagMs: this.config.DIAGNOSTICS_INGEST_LAG_MS,
      ruleSetVersion: DEFAULT_RULE_SET.version,
    })
      .then((n) => this.logger.debug({ instances: n }, 'avaliações agendadas'))
      .catch((err: unknown) => {
        const code = (err as { code?: string }).code ?? '';
        this.logger[PENDING_MIGRATION_CODES.has(code) ? 'warn' : 'error'](
          { err: err instanceof Error ? { message: err.message } : String(err) },
          PENDING_MIGRATION_CODES.has(code)
            ? 'agendamento de diagnósticos aguardando a migration 0005'
            : 'falha ao agendar diagnósticos',
        );
      })
      .finally(() => {
        this.scheduling = undefined;
      });
    return this.scheduling;
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.scheduling;
    await this.worker?.close();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue?.close();
    await this.pool?.end();
  }
}
