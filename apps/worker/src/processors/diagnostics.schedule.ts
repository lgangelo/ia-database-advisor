import { type DiagnosticsJob, diagnosticsJobId, diagnosticsJobSchema } from '@advisor/contracts';
import type { JobsOptions } from 'bullmq';
import type pg from 'pg';

/** O mínimo de uma fila BullMQ que o agendador usa (facilita testes sem Redis). */
export interface DiagnosticsQueue {
  add(name: string, data: DiagnosticsJob, opts?: JobsOptions): Promise<unknown>;
}

/**
 * Fim da janela da rodada: o último múltiplo do intervalo antes de `now − lag`. O atraso dá tempo
 * de o lote do agente chegar ao VictoriaMetrics antes de a janela ser avaliada.
 */
export function windowEndFor(nowMs: number, intervalMs: number, lagMs: number): number {
  return Math.floor((nowMs - lagMs) / intervalMs) * intervalMs;
}

export const DIAGNOSTICS_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 24 * 3600 },
};

/**
 * Uma rodada do agendador: lista os bancos a avaliar (função SECURITY DEFINER da migration 0005,
 * só identificadores) e enfileira um job por banco. O job id é determinístico (banco + janela):
 * várias réplicas do worker podem agendar ao mesmo tempo sem duplicar avaliações.
 * A lista vem em páginas (migration 0014) até acabar: nenhum banco fica de fora pela quantidade.
 */
export const SCHEDULE_PAGE = 1000;

export async function scheduleEvaluations(
  pool: Pick<pg.Pool, 'query'>,
  queue: DiagnosticsQueue,
  opts: { nowMs: number; intervalMs: number; lagMs: number; ruleSetVersion: number },
): Promise<number> {
  const windowEnd = new Date(windowEndFor(opts.nowMs, opts.intervalMs, opts.lagMs)).toISOString();
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const { rows }: { rows: { organization_id: string; instance_id: string }[] } = await pool.query(
      'SELECT organization_id, instance_id FROM advisor.instances_due_for_evaluation($1, $2)',
      [SCHEDULE_PAGE, after],
    );
    await Promise.all(
      rows.map((r) => {
        const job = diagnosticsJobSchema.parse({
          orgId: r.organization_id,
          instanceId: r.instance_id,
          windowEnd,
          ruleSetVersion: opts.ruleSetVersion,
        });
        return queue.add('evaluate', job, {
          ...DIAGNOSTICS_JOB_OPTIONS,
          jobId: diagnosticsJobId(job),
        });
      }),
    );
    total += rows.length;
    if (rows.length < SCHEDULE_PAGE) return total;
    after = rows.at(-1)!.instance_id;
  }
}
