import { z } from 'zod';
import { metricNameSchema, metricUnitSchema } from '../metrics/catalog';
import { databaseInstanceSchema, instanceEnvironmentSchema } from './agents';

/**
 * Dashboard por banco (E10-03) com widgets padronizados (E10-06). A API agrega as séries cruas do
 * `MetricsQueryService` (escopo de tenant) e devolve só números prontos: o navegador nunca monta
 * consulta nem fala com o VictoriaMetrics.
 */

/** Intervalos aceitos. Acima de 24 h a leitura é por amostragem (retenção: 30 dias). */
export const DASHBOARD_RANGES = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
} as const;
export const dashboardRangeSchema = z.enum(['15m', '1h', '6h', '24h', '7d', '30d']);
export type DashboardRange = z.infer<typeof dashboardRangeSchema>;

/** Quantos intervalos (pontos) cada série tem. */
export const DASHBOARD_BUCKETS = 60;
/** Em 30 dias, um ponto por dia: com 12 h, dia e noite alternados escondem a tendência. */
export const dashboardBuckets = (range: DashboardRange) =>
  range === '30d' ? 30 : DASHBOARD_BUCKETS;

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

/** Consulta pelo id do motor (nunca o texto), somada no período medido. */
export const statementUsageSchema = z.object({
  database: z.string(),
  queryId: z.string(),
  executions: z.number(),
  /** execuções × duração média, somado (ms). */
  totalMs: z.number(),
  avgMs: z.number(),
  /** Parte do tempo de todas as consultas medidas (0 a 1). */
  share: z.number(),
  /** Leituras lógicas médias por execução; null se o motor não informa. */
  avgReads: z.number().nullable(),
});
export type StatementUsage = z.infer<typeof statementUsageSchema>;

/** Uso de uma tabela no período. null = o motor não informa ou não chegou. */
export const tableUsageSchema = z.object({
  database: z.string(),
  table: z.string(),
  liveRows: z.number().nullable(),
  /** Leituras da tabela inteira no período, e linhas lidas nelas. */
  fullScans: z.number().nullable(),
  fullScanRows: z.number().nullable(),
  indexScans: z.number().nullable(),
  unusedIndexes: z.number().nullable(),
  /** SQL Server: buscas que usariam um índice que não existe, e o maior ganho estimado (0 a 1). */
  missingIndexUses: z.number().nullable(),
  missingIndexGain: z.number().nullable(),
});
export type TableUsage = z.infer<typeof tableUsageSchema>;

export const backupStatusSchema = z.object({
  /** Banco (SQL Server e Oracle com RMAN) ou rotina de backup por script (PostgreSQL e Oracle). */
  database: z.string(),
  recorded: z.boolean(),
  ageMs: z.number(),
  /** null = sem backup de log (modelo SIMPLE; Oracle fora do modo ARCHIVELOG). */
  logAgeMs: z.number().nullable(),
  /** Ritmo observado do backup de log (Oracle com RMAN); null nos demais. */
  logIntervalMs: z.number().nullable(),
  /** Espera normal entre execuções (rotina por script) ou ritmo observado (RMAN); null no SQL Server. */
  intervalMs: z.number().nullable(),
  /** false = a última execução falhou; null no SQL Server. */
  lastRunOk: z.boolean().nullable(),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;

export const backupKindSchema = z.enum(['full', 'incremental', 'log']);
export type BackupKind = z.infer<typeof backupKindSchema>;

/** Último backup de cada tipo (T-171). Tipo ausente = nenhum no histórico lido. */
export const backupHistorySchema = z.object({
  database: z.string(),
  /** Backups de dados com erro nas últimas 24 h; null sem essa medida. */
  failures24h: z.number().nullable(),
  kinds: z.array(
    z.object({
      kind: backupKindSchema,
      startedAt: z.string().nullable(),
      finishedAt: z.string(),
      durationMs: z.number().nullable(),
      /** Ritmo observado; null com poucos registros. */
      intervalMs: z.number().nullable(),
    }),
  ),
});
export type BackupHistory = z.infer<typeof backupHistorySchema>;

/** Banco de reserva (T-171). Os limites da defasagem saem de `standbyLimits`. */
export const standbyStatusSchema = z.object({
  name: z.string(),
  lagMs: z.number().nullable(),
  /** Os dados de até este instante já estão no banco de reserva. */
  appliedUntil: z.string().nullable(),
  /** Chegada do último arquivo de log. */
  lastSyncAt: z.string().nullable(),
  intervalMs: z.number().nullable(),
  plannedDelayMs: z.number().nullable(),
  /** O envio dos logs está válido; null sem essa medida. */
  destinationOk: z.boolean().nullable(),
});
export type StandbyStatus = z.infer<typeof standbyStatusSchema>;

/** Rotina agendada, em formato comum a todos os motores (T-172). */
export const routineStatusSchema = z.object({
  database: z.string(),
  name: z.string(),
  /** Código de ROUTINE_STATE. */
  state: z.number(),
  lastRunAt: z.string().nullable(),
  lastRunOk: z.boolean().nullable(),
  durationMs: z.number().nullable(),
  nextRunAt: z.string().nullable(),
  delayMs: z.number().nullable(),
  intervalMs: z.number().nullable(),
  failures24h: z.number().nullable(),
});
export type RoutineStatus = z.infer<typeof routineStatusSchema>;

export const databaseStateSchema = z.object({
  database: z.string(),
  /** Código de sys.databases.state; null = saiu da lista (removido ou OFFLINE sem visibilidade). */
  state: z.number().nullable(),
  /** Última coleta em que o banco apareceu. */
  lastSeenAt: z.string(),
});
export type DatabaseState = z.infer<typeof databaseStateSchema>;

/** Latência média de um banco no período (espera ÷ operações); null = nenhuma operação. */
export const databaseLatencySchema = z.object({
  database: z.string(),
  readMs: z.number().nullable(),
  writeMs: z.number().nullable(),
  /** Espera total no período (ordena a lista). */
  waitMs: z.number(),
});
export type DatabaseLatency = z.infer<typeof databaseLatencySchema>;

export const databaseLogStatusSchema = z.object({
  database: z.string(),
  /** Sobre o tamanho atual do arquivo de log (0 a 1). */
  usedRatio: z.number(),
  /** Código de sys.databases.log_reuse_wait; null sem dado. */
  reuseWait: z.number().nullable(),
});
export type DatabaseLogStatus = z.infer<typeof databaseLogStatusSchema>;

export const volumeUsageSchema = z.object({
  mount: z.string(),
  sizeBytes: z.number(),
  availableBytes: z.number(),
});
export type VolumeUsage = z.infer<typeof volumeUsageSchema>;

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
    /** Transações por segundo (soma dos bancos). */
    transactions: z.array(dashboardSeriesSchema),
    /** Bytes por segundo lidos e escritos em disco. */
    io: z.array(dashboardSeriesSchema),
    cache: z.array(dashboardSeriesSchema),
    cpu: z.array(dashboardSeriesSchema),
    /** Deadlocks em cada intervalo (contagem). */
    deadlocks: z.array(dashboardSeriesSchema),
    /** Tamanho por banco: os 3 maiores e a soma dos demais. */
    size: z.array(dashboardSeriesSchema),
    /** Lotes de comandos por segundo. */
    batches: z.array(dashboardSeriesSchema),
    /** Quanto tempo uma página fica na memória (ms). */
    pageLife: z.array(dashboardSeriesSchema),
    /** Espera média por operação de leitura e de escrita (ms), em todos os bancos. */
    ioLatency: z.array(dashboardSeriesSchema),
    /** Defasagem de cada banco de reserva (ms). */
    standbyLag: z.array(dashboardSeriesSchema),
    /** Uso do log nos 3 bancos mais cheios. */
    logUsed: z.array(dashboardSeriesSchema),
    /** Memória total e livre do servidor. */
    serverMemory: z.array(dashboardSeriesSchema),
  }),
  /** Período anterior de mesma duração, já no eixo do atual. Vazio sem dado antigo. */
  previous: z.object({
    transactions: z.array(dashboardSeriesSchema),
    connections: z.array(dashboardSeriesSchema),
  }),
  /** Consultas que mais somaram tempo. Em 7 e 30 dias, só as últimas 24 h (`windowMs`). */
  statements: z.object({ windowMs: z.number(), items: z.array(statementUsageSchema) }),
  /** Tabelas medidas pelo agente (as de maior uso; não é a lista completa do banco). */
  tables: z.array(tableUsageSchema),
  /** Backup de cada banco na última coleta (SQL Server) ou de cada rotina por script (PostgreSQL e Oracle); vazio sem coleta recente. */
  backups: z.array(backupStatusSchema),
  /** Detalhe por tipo de backup (Oracle com RMAN); vazio sem coleta recente. */
  backupHistory: z.array(backupHistorySchema),
  /** Bancos de reserva; null = não verificado, lista vazia = nenhum conhecido. */
  standbys: z.array(standbyStatusSchema).nullable(),
  /** Rotinas agendadas, as de problema primeiro; null = não verificado. */
  routines: z
    .object({
      /** Total no banco: pode ser maior que a lista (teto de séries). */
      total: z.number(),
      items: z.array(routineStatusSchema),
    })
    .nullable(),
  /** SQL Server: bancos que não estão ONLINE na última coleta, ou que saíram da lista na janela. */
  databaseStates: z.array(databaseStateSchema),
  /** Os 3 bancos que mais esperaram pelo disco no período. */
  ioByDatabase: z.array(databaseLatencySchema),
  /** Log dos 3 bancos mais cheios na última coleta. */
  logs: z.array(databaseLogStatusSchema),
  /** Volumes com arquivo de banco na última coleta, o mais cheio primeiro. */
  volumes: z.array(volumeUsageSchema),
  /** Quanto os bancos cresceram entre a primeira e a última medida; null com uma medida só. */
  growth: z.object({ changeBytes: z.number(), spanMs: z.number() }).nullable(),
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

// ---------------------------------------------------------------------------------------------
// Painel global (E10-04): todos os bancos da organização, pelos mesmos números do painel do banco.
// ---------------------------------------------------------------------------------------------

/**
 * Filtros globais (E10-09): os mesmos da URL do app (`?banco=&ambiente=&intervalo=`). Filtram no
 * servidor, para os totais baterem com a tabela. Um id de outra organização não acha nada (RLS):
 * o link compartilhado não dá acesso a quem não é membro.
 */
export const globalDashboardQuerySchema = z.object({
  range: dashboardRangeSchema.default('15m'),
  instanceId: z.uuid().optional(),
  environment: instanceEnvironmentSchema.optional(),
});
export type GlobalDashboardQuery = z.infer<typeof globalDashboardQuerySchema>;

export const severityCountsSchema = z.object({
  CRITICAL: z.number().int(),
  HIGH: z.number().int(),
  MEDIUM: z.number().int(),
  LOW: z.number().int(),
  INFO: z.number().int(),
});
export type SeverityCounts = z.infer<typeof severityCountsSchema>;

/** up/down = último db_up na janela; no_data = sem amostra; unknown = métricas indisponíveis. */
export const instanceHealthSchema = z.enum(['up', 'down', 'no_data', 'unknown']);
export type InstanceHealth = z.infer<typeof instanceHealthSchema>;

export const globalDashboardInstanceSchema = z.object({
  instance: databaseInstanceSchema,
  health: instanceHealthSchema,
  hasData: z.boolean(),
  lastSampleAt: z.string().nullable(),
  stats: z.object({
    activeSessions: dashboardStatSchema,
    blockedSessions: dashboardStatSchema,
    connections: dashboardStatSchema,
    connectionsUsableMax: dashboardStatSchema,
    connectionUsage: dashboardStatSchema,
    cpuUsage: dashboardStatSchema,
  }),
  /** Coletores cuja última coleta falhou (db_collector_up = 0). */
  collectorsFailing: z.number().int(),
  findings: z.object({ open: z.number().int(), bySeverity: severityCountsSchema }),
});
export type GlobalDashboardInstance = z.infer<typeof globalDashboardInstanceSchema>;

export const dashboardFilterOptionSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  engine: databaseInstanceSchema.shape.engine,
  environment: instanceEnvironmentSchema,
});
export type DashboardFilterOption = z.infer<typeof dashboardFilterOptionSchema>;

export const globalDashboardSchema = z.object({
  range: dashboardRangeSchema,
  /** Filtros aplicados (E10-09). */
  filters: z.object({
    instanceId: z.uuid().nullable(),
    environment: instanceEnvironmentSchema.nullable(),
  }),
  /** Todos os bancos da organização, para o seletor de filtro (sem métricas). */
  options: z.array(dashboardFilterOptionSchema),
  generatedAt: z.string(),
  /** false = o VictoriaMetrics não respondeu para algum banco (os achados continuam valendo). */
  metricsAvailable: z.boolean(),
  totals: z.object({
    instances: z.number().int(),
    byHealth: z.record(instanceHealthSchema, z.number().int()),
    findingsOpen: z.number().int(),
    findingsBySeverity: severityCountsSchema,
  }),
  instances: z.array(globalDashboardInstanceSchema),
});
export type GlobalDashboard = z.infer<typeof globalDashboardSchema>;

export const listInstancesResponseSchema = z.object({
  items: z.array(databaseInstanceSchema),
});
export type ListInstancesResponse = z.infer<typeof listInstancesResponseSchema>;
