import { z } from 'zod';
import { agentErrorSchema, collectorStateSchema } from '../agent';
import {
  MAX_LABEL_VALUE_LENGTH,
  metricLabelSchema,
  metricNameSchema,
  metricTypeSchema,
  engineSchema,
  metricUnitSchema,
} from '../metrics/catalog';
import { agentStatusSchema } from './agents';
import { dashboardRangeSchema, dashboardSeriesSchema } from './dashboard';

/**
 * Tela "Últimas coletas" (E10-11, D-22, T-120): uma linha por série, com o último valor, o
 * horário, o coletor e a situação; métricas do catálogo que nunca chegaram também aparecem, com o
 * motivo quando o sistema sabe. Ausência é `null`, nunca zero.
 *
 * O alvo hoje é sempre um banco (`instance`). As métricas de servidor (T-121, `host_*`) vão
 * entrar como um segundo tipo de alvo, `host`, sem mudar o formato das linhas.
 */
/** Histórico lê amostras cruas: no máximo 24 h. */
export const latestDataRangeSchema = dashboardRangeSchema.exclude(['7d', '30d']);

export const latestDataTargetTypeSchema = z.enum(['instance']);
export type LatestDataTargetType = z.infer<typeof latestDataTargetTypeSchema>;

/** `fresh`: em dia. `late`: passou de 2 intervalos do coletor. `missing`: sem amostra na janela. */
export const latestDataStatusSchema = z.enum(['fresh', 'late', 'missing']);
export type LatestDataStatus = z.infer<typeof latestDataStatusSchema>;

/**
 * Por que a série está atrasada ou sem dado. `unknown` quando o sistema não sabe: nunca um
 * motivo inventado.
 */
export const latestDataReasonCodeSchema = z.enum([
  /** A métrica não existe nesta engine (catálogo). */
  'not_in_engine',
  /** A engine aceita a métrica, mas nenhum coletor do agente a envia ainda. */
  'not_collected_by_agent',
  /** O agente não consegue conectar no banco (db_up = 0 ou coletor da instância com erro). */
  'database_unreachable',
  /** O coletor que envia a métrica falhou (o erro do agente vai em `detail`). */
  'collector_error',
  /** O coletor está desativado no agente (versão, edição ou extensão ausente). */
  'collector_disabled',
  /** O pg_stat_statements não está instalado ou carregado no banco da conexão. */
  'extension_missing',
  /** O Query Store não está ligado em nenhum banco acessível (SQL Server). */
  'query_store_off',
  /** O coletor ainda não terminou a primeira execução. */
  'collector_starting',
  /** O agente parou de mandar heartbeat. */
  'agent_offline',
  /** O coletor roda sem erro, mas não devolveu série desta métrica (ex.: nenhum deadlock, nenhuma tabela). */
  'no_series',
  'unknown',
]);
export type LatestDataReasonCode = z.infer<typeof latestDataReasonCodeSchema>;

export const latestDataReasonSchema = z.object({
  code: latestDataReasonCodeSchema,
  message: z.string(),
  /** Erro que o agente enviou no heartbeat, quando há (código estável e mensagem curta, sem SQL). */
  detail: agentErrorSchema.nullable(),
});
export type LatestDataReason = z.infer<typeof latestDataReasonSchema>;

const labelsSchema = z.record(z.string(), z.string().max(MAX_LABEL_VALUE_LENGTH));

export const latestDataItemSchema = z.object({
  /** Identifica a série (métrica + rótulos) na página e no link do histórico. */
  key: z.string(),
  metric: metricNameSchema,
  type: metricTypeSchema,
  unit: metricUnitSchema,
  /** Rótulos da série (database, table, wait_class, query_id...). Vazio em métrica sem série. */
  labels: labelsSchema,
  /** Coletor que enviou (rótulo da série) ou, sem série, o que deveria enviar; null se nenhum. */
  collector: z.string().nullable(),
  status: latestDataStatusSchema,
  reason: latestDataReasonSchema.nullable(),
  /** Horário da amostra mais recente na janela; null = sem amostra. */
  lastSampleAt: z.string().nullable(),
  /** Último valor como chegou (contador: o acumulado bruto). null = sem amostra. */
  value: z.number().nullable(),
  /** Contadores: variação por segundo entre as duas últimas amostras; null sem duas amostras. */
  ratePerSecond: z.number().nullable(),
  /** Intervalo efetivo do coletor (T-110), base do "atrasada". */
  expectedIntervalMs: z.number().int().nullable(),
});
export type LatestDataItem = z.infer<typeof latestDataItemSchema>;

export const latestDataCollectorSchema = z.object({
  id: z.string(),
  cycle: z.enum(['fast', 'slow']),
  intervalMs: z.number().int(),
  /** Estado do último heartbeat; `unknown` se o agente não informou este coletor. */
  state: z.union([collectorStateSchema, z.literal('unknown')]),
  /** Última execução (com ou sem sucesso) vista nas amostras de db_collector_up. */
  lastRunAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  lastError: agentErrorSchema.nullable(),
  /** Execuções e falhas na janela (amostras de db_collector_up = 1 e = 0). */
  runsInWindow: z.number().int(),
  failuresInWindow: z.number().int(),
});
export type LatestDataCollector = z.infer<typeof latestDataCollectorSchema>;

export const latestDataTargetSchema = z.object({
  type: latestDataTargetTypeSchema,
  id: z.uuid(),
  name: z.string(),
  engine: engineSchema,
  agent: z.object({
    id: z.uuid(),
    name: z.string(),
    status: agentStatusSchema,
    lastHeartbeatAt: z.string().nullable(),
  }),
});

export const LATEST_DATA_MAX_LIMIT = 200;

export const latestDataQuerySchema = z.object({
  targetType: latestDataTargetTypeSchema.default('instance'),
  targetId: z.uuid(),
  collector: z.string().max(64).optional(),
  status: latestDataStatusSchema.optional(),
  /** Busca no nome técnico, no nome legível (enviado pelo app) e nos valores dos rótulos. */
  q: z.string().trim().max(100).optional(),
  /**
   * Métricas cujo nome legível casou com a busca (o app resolve, porque os nomes legíveis moram
   * nele), separadas por vírgula. Uma linha entra se casar com `q` OU estiver aqui.
   */
  metrics: z
    .string()
    .max(2000)
    .transform((s) =>
      s
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean),
    )
    .pipe(z.array(metricNameSchema).max(64))
    .optional(),
  limit: z.coerce.number().int().min(1).max(LATEST_DATA_MAX_LIMIT).default(100),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
export type LatestDataQuery = z.infer<typeof latestDataQuerySchema>;

export const latestDataResponseSchema = z.object({
  target: latestDataTargetSchema,
  generatedAt: z.string(),
  /** Janela lida para achar o último valor (curta: 3 × o maior intervalo efetivo, até 3 h). */
  windowMs: z.number().int(),
  collectors: z.array(latestDataCollectorSchema),
  /** Contagem por situação, antes da paginação e do filtro de situação. */
  counts: z.object({ fresh: z.number().int(), late: z.number().int(), missing: z.number().int() }),
  total: z.number().int(),
  items: z.array(latestDataItemSchema),
});
export type LatestDataResponse = z.infer<typeof latestDataResponseSchema>;

/** Rótulos aceitos no histórico: só os que o agente pode enviar. */
export const latestDataHistoryLabelsSchema = z
  .string()
  .max(2000)
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'rótulos inválidos (JSON)' });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .partialRecord(metricLabelSchema, z.string().max(MAX_LABEL_VALUE_LENGTH))
      .refine((r) => Object.keys(r).length <= 8, 'rótulos demais'),
  );

export const latestDataHistoryQuerySchema = z.object({
  targetType: latestDataTargetTypeSchema.default('instance'),
  targetId: z.uuid(),
  metric: metricNameSchema,
  /** JSON com os rótulos da série (os da linha da tela). Sem ele: série sem rótulos. */
  labels: latestDataHistoryLabelsSchema.optional(),
  range: latestDataRangeSchema.default('1h'),
});
export type LatestDataHistoryQuery = z.infer<typeof latestDataHistoryQuerySchema>;

export const latestDataHistorySchema = z.object({
  metric: metricNameSchema,
  type: metricTypeSchema,
  labels: labelsSchema,
  range: z.object({
    key: dashboardRangeSchema,
    startMs: z.number(),
    endMs: z.number(),
    stepMs: z.number(),
  }),
  /** Gauge: o valor. Contador: a variação por segundo (unidade da métrica por segundo). */
  series: dashboardSeriesSchema,
  /** Contadores: o acumulado bruto, para quem quiser conferir; null em gauge. */
  raw: dashboardSeriesSchema.nullable(),
});
export type LatestDataHistory = z.infer<typeof latestDataHistorySchema>;
