import { z } from 'zod';
import { metricNameSchema, metricUnitSchema } from '../metrics/catalog';
import { databaseInstanceSchema } from './agents';

/**
 * Dashboard por banco (E10-03) com widgets padronizados (E10-06). A API agrega as séries cruas do
 * `MetricsQueryService` (escopo de tenant) e devolve só números prontos: o navegador nunca monta
 * consulta nem fala com o VictoriaMetrics.
 */

/** Intervalos aceitos. O maior é o teto de janela do MetricsQueryService (24 h). */
export const DASHBOARD_RANGES = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
} as const;
export const dashboardRangeSchema = z.enum(['15m', '1h', '6h', '24h']);
export type DashboardRange = z.infer<typeof dashboardRangeSchema>;

/** Quantos intervalos (pontos) cada série tem, qualquer que seja a janela. */
export const DASHBOARD_BUCKETS = 60;

export const instanceDashboardQuerySchema = z.object({
  range: dashboardRangeSchema.default('1h'),
});
export type InstanceDashboardQuery = z.infer<typeof instanceDashboardQuerySchema>;

/** Ponto de série: [início do intervalo em ms, valor] — `null` quando não houve amostra. */
export const dashboardPointSchema = z.tuple([z.number(), z.number().nullable()]);
export type DashboardPoint = z.infer<typeof dashboardPointSchema>;

/** Número com tendência: valor mais recente e o primeiro valor da janela, para comparar. */
export const dashboardStatSchema = z.object({
  /** null = nenhuma amostra na janela (nunca 0 inventado). */
  current: z.number().nullable(),
  /** Primeiro valor da janela (base da tendência); null se só houve um intervalo com dado. */
  first: z.number().nullable(),
  unit: metricUnitSchema,
  /** Instante da amostra mais recente (ISO) ou null. */
  lastSampleAt: z.string().nullable(),
});
export type DashboardStat = z.infer<typeof dashboardStatSchema>;

export const dashboardSeriesSchema = z.object({
  key: z.string(),
  label: z.string(),
  unit: metricUnitSchema,
  points: z.array(dashboardPointSchema),
});
export type DashboardSeries = z.infer<typeof dashboardSeriesSchema>;

export const dashboardTopItemSchema = z.object({
  label: z.string(),
  value: z.number(),
});
export type DashboardTopItem = z.infer<typeof dashboardTopItemSchema>;

export const instanceDashboardSchema = z.object({
  instance: databaseInstanceSchema,
  range: z.object({
    key: dashboardRangeSchema,
    startMs: z.number(),
    endMs: z.number(),
    stepMs: z.number(),
  }),
  generatedAt: z.string(),
  /** false = nenhuma amostra de nenhuma métrica na janela: a tela mostra o estado vazio. */
  hasData: z.boolean(),
  /** db_up mais recente: true/false, ou null se o agente nunca mandou. */
  availability: z.object({ up: z.boolean().nullable(), lastSampleAt: z.string().nullable() }),
  stats: z.object({
    activeSessions: dashboardStatSchema,
    blockedSessions: dashboardStatSchema,
    connections: dashboardStatSchema,
    /** `db_connections_usable_max` (denominador da DB-004). 0 no SQL Server = sem limite. */
    connectionsUsableMax: dashboardStatSchema,
    /** conexões / limite utilizável; null sem limite (0) ou sem dado. */
    connectionUsage: dashboardStatSchema,
    cacheHitRatio: dashboardStatSchema,
    cpuUsage: dashboardStatSchema,
    /** Deadlocks na janela (aumento do contador, com reinícios tratados). */
    deadlocks: z.object({ total: z.number().nullable() }),
  }),
  series: z.object({
    sessions: z.array(dashboardSeriesSchema),
    connections: z.array(dashboardSeriesSchema),
  }),
  waits: z.object({
    /** Classes de wait em ordem decrescente de tempo total (no máximo 12). */
    classes: z.array(z.string()),
    /** Início de cada intervalo (ms). */
    buckets: z.array(z.number()),
    /** [índice do intervalo, índice da classe, ms de espera por segundo]. Só células com valor. */
    cells: z.array(z.tuple([z.number(), z.number(), z.number()])),
    /** Top 5 classes pelo tempo de espera total na janela (ms). */
    top: z.array(dashboardTopItemSchema),
  }),
  /** Top 5 bancos pelo tamanho mais recente (bytes). */
  topDatabasesBySize: z.array(dashboardTopItemSchema),
  collectors: z.array(
    z.object({
      collector: z.string(),
      /** Última coleta deste coletor terminou sem erro? null se nunca reportou. */
      up: z.boolean().nullable(),
      lastSampleAt: z.string().nullable(),
      /** Coletas com falha (db_collector_up = 0) na janela. */
      failures: z.number().int(),
      samples: z.number().int(),
    }),
  ),
  /** Cobertura: métricas do catálogo para a engine × as que chegaram na janela. */
  coverage: z.object({
    expected: z.array(metricNameSchema),
    received: z.array(metricNameSchema),
    missing: z.array(metricNameSchema),
    ratio: z.number(),
  }),
});
export type InstanceDashboard = z.infer<typeof instanceDashboardSchema>;

export const listInstancesResponseSchema = z.object({
  items: z.array(databaseInstanceSchema),
});
export type ListInstancesResponse = z.infer<typeof listInstancesResponseSchema>;
