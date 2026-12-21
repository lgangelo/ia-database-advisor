import { z } from 'zod';

/** Fila de avaliação de diagnósticos (API_CONTRACTS §3): produzida pelo agendador do worker. */
export const DIAGNOSTICS_QUEUE = 'diagnostics.evaluate';

export const diagnosticsJobSchema = z.object({
  orgId: z.uuid(),
  instanceId: z.uuid(),
  /** Fim da janela avaliada (ISO UTC), alinhado ao intervalo do agendador. */
  windowEnd: z.iso.datetime(),
  ruleSetVersion: z.number().int().min(1),
});
export type DiagnosticsJob = z.infer<typeof diagnosticsJobSchema>;

/** Job id determinístico: o mesmo banco e a mesma janela nunca entram duas vezes na fila. */
export function diagnosticsJobId(job: Pick<DiagnosticsJob, 'instanceId' | 'windowEnd'>): string {
  return `diag-${job.instanceId}-${Date.parse(job.windowEnd)}`;
}
