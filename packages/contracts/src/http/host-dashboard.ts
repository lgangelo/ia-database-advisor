import { z } from 'zod';
import { agentSummarySchema } from './agents';
import { dashboardRangeSchema, dashboardSeriesSchema, dashboardStatSchema } from './dashboard';

/**
 * Página do servidor (E09-25, D-22, T-121): métricas do sistema operacional da máquina do agente.
 * Mesmo modelo do dashboard do banco: a API lê pelo `MetricsQueryService` (agente conferido sob
 * RLS) e devolve números prontos. Sem dado → `null`, nunca 0 inventado.
 */

export const hostDashboardQuerySchema = z.object({
  range: dashboardRangeSchema.default('1h'),
});
export type HostDashboardQuery = z.infer<typeof hostDashboardQuerySchema>;

/**
 * Por que a página tem ou não números:
 * - `ok`: chegaram métricas do servidor na janela;
 * - `no_data`: liberado e sistema suportado, mas nada chegou na janela (agente antigo, parado ou
 *   ainda sem a coleta do servidor);
 * - `os_not_supported`: o sistema do agente ainda não tem coleta do servidor (hoje só Linux);
 * - `feature_disabled`: o recurso `host_metrics.collect` não está liberado para a organização.
 */
export const hostSupportStatusSchema = z.enum([
  'ok',
  'no_data',
  'os_not_supported',
  'feature_disabled',
]);
export type HostSupportStatus = z.infer<typeof hostSupportStatusSchema>;

/** Sistemas com coleta do servidor no agente (D-22: começa pelo Linux). */
export const HOST_METRICS_SUPPORTED_OS = ['linux'] as const;

export const hostFilesystemSchema = z.object({
  mount: z.string(),
  sizeBytes: z.number().nullable(),
  availableBytes: z.number().nullable(),
  /** 1 − disponível / tamanho; null sem os dois valores. */
  usedRatio: z.number().nullable(),
  lastSampleAt: z.string().nullable(),
});
export type HostFilesystem = z.infer<typeof hostFilesystemSchema>;

export const hostDashboardSchema = z.object({
  agent: agentSummarySchema,
  status: hostSupportStatusSchema,
  range: z.object({
    key: dashboardRangeSchema,
    startMs: z.number(),
    endMs: z.number(),
    stepMs: z.number(),
  }),
  generatedAt: z.string(),
  /** Amostra mais recente de qualquer métrica do servidor na janela (ISO) ou null. */
  lastSampleAt: z.string().nullable(),
  stats: z.object({
    cpuUsage: dashboardStatSchema,
    cpuIowait: dashboardStatSchema,
    load1: dashboardStatSchema,
    cpuCount: dashboardStatSchema,
    memoryTotal: dashboardStatSchema,
    memoryAvailable: dashboardStatSchema,
    /** 1 − disponível / total. */
    memoryUsage: dashboardStatSchema,
    swapTotal: dashboardStatSchema,
    swapUsed: dashboardStatSchema,
    uptime: dashboardStatSchema,
  }),
  series: z.object({
    /** Uso de CPU e iowait (ratio). */
    cpu: z.array(dashboardSeriesSchema),
    /** Carga de 1 min e número de CPUs (count). */
    load: z.array(dashboardSeriesSchema),
    /** Memória usada (total − disponível) e swap usada (bytes). */
    memory: z.array(dashboardSeriesSchema),
    /** Bytes por segundo lidos e escritos, por disco (`device`). */
    diskThroughput: z.array(dashboardSeriesSchema),
    /** Fração do tempo com o disco ocupado, por disco (ratio, de `host_disk_busy_ms_total`). */
    diskBusy: z.array(dashboardSeriesSchema),
    /** Bytes por segundo recebidos e enviados, por interface. */
    network: z.array(dashboardSeriesSchema),
  }),
  /** Sistemas de arquivos pelo valor mais recente, do mais cheio ao mais vazio. */
  filesystems: z.array(hostFilesystemSchema),
});
export type HostDashboard = z.infer<typeof hostDashboardSchema>;
