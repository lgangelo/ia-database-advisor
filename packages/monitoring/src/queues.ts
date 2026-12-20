import type { Counter, Gauge, Histogram, MetricsRegistry } from './registry';

/** Estados do BullMQ amostrados a cada coleta (backlog e falhas retidas). */
export const QUEUE_STATES = [
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
  'failed',
] as const;

/** O mínimo de uma Queue do BullMQ que a coleta usa (permite testar sem Redis). */
export interface QueueCountsSource {
  readonly name: string;
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
}

/** O que a métrica de duração precisa de um job terminado (subconjunto do Job do BullMQ). */
export interface FinishedJobLike {
  processedOn?: number | undefined;
  finishedOn?: number | undefined;
}

export type JobOutcome = 'completed' | 'failed';

/**
 * Métricas das filas BullMQ: backlog por estado (inclui a DLQ, que é uma fila comum
 * `<fila>.dlq`), jobs processados por resultado, duração e envios à DLQ.
 * Rótulos: só o NOME da fila e o estado/resultado — nunca id de job, organização ou usuário.
 */
export class QueueMetrics {
  private readonly jobs: Gauge;
  private readonly processed: Counter;
  private readonly duration: Histogram;
  private readonly deadLettered: Counter;
  private readonly sources: QueueCountsSource[] = [];

  constructor(registry: MetricsRegistry) {
    this.jobs = registry.gauge({
      name: 'advisor_queue_jobs',
      help: 'Jobs na fila por estado no momento da coleta (waiting/prioritized/delayed = backlog).',
      labelNames: ['queue', 'state'],
    });
    this.processed = registry.counter({
      name: 'advisor_queue_jobs_processed_total',
      help: 'Execuções de job terminadas, por fila e resultado (failed conta cada tentativa que falhou).',
      labelNames: ['queue', 'outcome'],
    });
    this.duration = registry.histogram({
      name: 'advisor_queue_job_duration_seconds',
      help: 'Duração da execução de um job (segundos), por fila e resultado.',
      labelNames: ['queue', 'outcome'],
    });
    this.deadLettered = registry.counter({
      name: 'advisor_queue_dead_lettered_total',
      help: 'Jobs enviados à DLQ (tentativas esgotadas ou falha permanente), por fila de origem.',
      labelNames: ['queue'],
    });
    registry.addCollector(() => this.sample());
  }

  /** Acompanha o backlog desta fila a cada coleta. */
  watch(source: QueueCountsSource): void {
    this.sources.push(source);
  }

  /** Para de acompanhar a fila (antes de fechá-la no shutdown). */
  unwatch(source: QueueCountsSource): void {
    const i = this.sources.indexOf(source);
    if (i >= 0) this.sources.splice(i, 1);
  }

  jobFinished(queue: string, outcome: JobOutcome, job: FinishedJobLike | undefined): void {
    this.processed.inc({ queue, outcome });
    if (job?.processedOn !== undefined && job.finishedOn !== undefined) {
      this.duration.observe(Math.max(0, job.finishedOn - job.processedOn) / 1000, {
        queue,
        outcome,
      });
    }
  }

  jobDeadLettered(queue: string): void {
    this.deadLettered.inc({ queue });
  }

  /** Lê as contagens de todas as filas; uma fila com erro não impede as outras. */
  async sample(): Promise<void> {
    const results = await Promise.allSettled(
      this.sources.map(async (s) => ({
        name: s.name,
        counts: await s.getJobCounts(...QUEUE_STATES),
      })),
    );
    const errors: unknown[] = [];
    for (const r of results) {
      if (r.status === 'rejected') {
        errors.push(r.reason);
        continue;
      }
      for (const state of QUEUE_STATES) {
        this.jobs.set(r.value.counts[state] ?? 0, { queue: r.value.name, state });
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'falha ao ler contagens de fila');
    }
  }
}
