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
 */
export async function scheduleEvaluations(
  pool: Pick<pg.Pool, 'query'>,
  queue: DiagnosticsQueue,
  opts: { nowMs: number; intervalMs: number; lagMs: number; ruleSetVersion: number },
): Promise<number> {
  const windowEnd = new Date(windowEndFor(opts.nowMs, opts.intervalMs, opts.lagMs)).toISOString();
  const { rows } = await pool.query<{ organization_id: string; instance_id: string }>(
    'SELECT organization_id, instance_id FROM advisor.instances_due_for_evaluation()',
  );
  for (const r of rows) {
    const job = diagnosticsJobSchema.parse({
      orgId: r.organization_id,
      instanceId: r.instance_id,
      windowEnd,
      ruleSetVersion: opts.ruleSetVersion,
    });
    await queue.add('evaluate', job, { ...DIAGNOSTICS_JOB_OPTIONS, jobId: diagnosticsJobId(job) });
  }
  return rows.length;
}
