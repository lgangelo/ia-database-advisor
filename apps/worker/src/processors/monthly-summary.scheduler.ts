import { type Logger, systemClock } from '@advisor/core';
import { createPool } from '@advisor/database';
import { FindingsService, MonthlySummaryCollector, type SummaryEmail } from '@advisor/diagnostics';
import { EMAIL_QUEUE, enqueueEmail, queueOptions } from '@advisor/notifications';
import { MetricsQueryService, VictoriaMetricsReader } from '@advisor/telemetry';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { LOGGER, WORKER_CONFIG } from '../tokens';

/** Erros do PostgreSQL que indicam migration ainda não aplicada (função/tabela inexistente). */
const PENDING_MIGRATION_CODES = new Set(['42883', '3F000', '42P01']);

/** Job de e-mail do resumo: só o link. O id repete para o mesmo mês e pessoa, e a fila descarta. */
export function summaryEmailJob(e: SummaryEmail, appUrl: string) {
  return {
    jobId: `monthly-summary-${e.orgId}-${e.month}-${e.userId}`,
    job: {
      template: 'monthly_summary' as const,
      to: e.to,
      orgId: e.orgId,
      data: {
        month: e.month,
        organizationName: e.organizationName,
        summaryUrl: `${appUrl.replace(/\/+$/, '')}/orgs/${e.orgId}/resumo?mes=${e.month}`,
      },
    },
  };
}

/**
 * Resumo mensal (T-167): a cada MONTHLY_SUMMARY_INTERVAL_MS confere que dias faltam guardar e que
 * meses já podem fechar. Quase toda rodada não tem o que fazer; rodar de hora em hora, em vez de uma
 * vez por dia, é o que recupera sozinho uma parada do worker ou das métricas.
 */
@Injectable()
export class MonthlySummaryScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private pool: pg.Pool | undefined;
  private queue: Queue | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private collector: Pick<MonthlySummaryCollector, 'runOnce'> | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.logger = logger.child({ job: 'monthly-summary' });
  }

  onApplicationBootstrap(): void {
    const { DATABASE_URL, VICTORIAMETRICS_URL, APP_URL, REDIS_URL, QUEUE_PREFIX } = this.config;
    if (!DATABASE_URL || !VICTORIAMETRICS_URL || !APP_URL) {
      this.logger.warn(
        'DATABASE_URL, VICTORIAMETRICS_URL ou APP_URL ausente: resumo mensal desligado',
      );
      return;
    }
    const pool = createPool({
      connectionString: DATABASE_URL,
      max: 3,
      applicationName: 'advisor-worker-monthly-summary',
    });
    const queue = new Queue(EMAIL_QUEUE, queueOptions(REDIS_URL, QUEUE_PREFIX));
    queue.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'fila de e-mail indisponível'),
    );
    this.pool = pool;
    this.queue = queue;
    this.start(
      new MonthlySummaryCollector({
        pool,
        clock: systemClock,
        logger: this.logger,
        findings: new FindingsService({ pool }),
        metrics: new MetricsQueryService({
          pool,
          reader: new VictoriaMetricsReader(VICTORIAMETRICS_URL),
        }),
        sendEmail: (e) => {
          const { job, jobId } = summaryEmailJob(e, APP_URL);
          return enqueueEmail(queue, job, { jobId });
        },
      }),
    );
  }

  /** Separado do bootstrap para os testes injetarem um coletor falso. */
  start(collector: Pick<MonthlySummaryCollector, 'runOnce'>): void {
    this.collector = collector;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.config.MONTHLY_SUMMARY_INTERVAL_MS);
    this.timer.unref();
  }

  /** Uma rodada por vez neste processo; erro é registrado e a próxima rodada tenta de novo. */
  runOnce(): Promise<void> {
    if (!this.collector) return Promise.resolve();
    this.running ??= this.collector
      .runOnce()
      .then((r) => {
        if (r.days || r.failedDays || r.closed.length || r.emails) {
          this.logger.info(r, 'resumo mensal atualizado');
        }
      })
      .catch((err: unknown) => {
        const pending = PENDING_MIGRATION_CODES.has((err as { code?: string }).code ?? '');
        this.logger[pending ? 'warn' : 'error'](
          { err: { message: err instanceof Error ? err.message : String(err) } },
          pending ? 'resumo mensal aguardando a migration 0018' : 'falha no resumo mensal',
        );
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.queue?.close();
    await this.pool?.end();
  }
}
