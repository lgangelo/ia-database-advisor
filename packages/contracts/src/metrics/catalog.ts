import { z } from 'zod';

/**
 * Catálogo de métricas normalizadas (E10-01, PRODUCT §8.4 e §20, API_CONTRACTS §2.3).
 *
 * Fonte única para o agente (o que pode enviar), para a ingestão (o que aceitar)
 * e para o diagnostics (o que as regras leem). Mudar o significado de uma métrica
 * exige subir METRIC_CATALOG_VERSION; acrescentar métrica nova não muda as existentes.
 */
export const METRIC_CATALOG_VERSION = 1;

export const engineSchema = z.enum(['sqlserver', 'oracle', 'postgresql']);
export type Engine = z.infer<typeof engineSchema>;
export const ENGINES: readonly Engine[] = engineSchema.options;

/** Counters vão crus; deltas, resets e taxas são calculados na consulta (API_CONTRACTS §2.3). */
export const metricTypeSchema = z.enum(['gauge', 'counter']);
export type MetricType = z.infer<typeof metricTypeSchema>;

/**
 * Unidades aceitas. `bool` só admite 0 ou 1; `ratio` fica entre 0 e 1;
 * as demais são não negativas.
 */
export const metricUnitSchema = z.enum([
  'bool',
  'count',
  'sessions',
  'connections',
  'bytes',
  'ratio',
  'ms',
]);
export type MetricUnit = z.infer<typeof metricUnitSchema>;

/**
 * Labels injetados pelo backend a partir do lote e da credencial do agente.
 * Se o agente enviar algum deles, a amostra é rejeitada.
 */
export const RESERVED_LABELS = [
  'organization_id',
  'instance_id',
  'engine',
  'environment',
  'collector',
] as const;
export type ReservedLabel = (typeof RESERVED_LABELS)[number];

/**
 * Labels que o agente pode enviar (nunca SQL, session id ou dado de negócio). `table` (schema.tabela)
 * e `query_id` (id estável da consulta no motor, nunca o texto) identificam um objeto (`tablespace` também; `contents` marca o tipo da tablespace, hoje só "permanent"): as métricas que o usam têm teto de séries por banco (`maxSeriesPerDatabase`).
 */
export const metricLabelSchema = z.enum([
  'database',
  'wait_class',
  'table',
  'query_id',
  'tablespace',
  'contents',
  // Rotina agendada no banco (T-172) ou rotina de backup por script (T-135): só o nome, nunca o comando.
  'routine',
  // Tipo do backup (full, incremental, log) e nome do banco de reserva (T-171).
  'kind',
  'standby',
  // Servidor (escopo host, T-121): ponto de montagem, disco e interface de rede.
  'mount',
  'device',
  'interface',
]);

/**
 * Teto PROVISÓRIO de séries por banco, em cada item de telemetria, das métricas por objeto
 * (tabela, índice, consulta): o agente envia só o top N e a ingestão recusa o excedente (T-99).
 */
export const OBJECT_SERIES_PER_DATABASE = 20;
export type MetricLabel = z.infer<typeof metricLabelSchema>;

/**
 * Escopo da métrica (T-121): `instance` = de um banco (item com `instanceRef`, série com
 * `instance_id`); `host` = do sistema operacional do servidor do agente (lista `host` do lote,
 * série só com `organization_id` e `agent_id`). Métrica de um escopo no outro é recusada.
 */
export const metricScopeSchema = z.enum(['instance', 'host']);
export type MetricScope = z.infer<typeof metricScopeSchema>;

/** Teto PROVISÓRIO de séries por servidor das métricas host_* com rótulo (mount, device, interface). */
export const HOST_SERIES_PER_METRIC = 20;

export interface MetricDefinition {
  readonly name: string;
  readonly type: MetricType;
  readonly unit: MetricUnit;
  /** Labels que o agente pode enviar além dos reservados. */
  readonly labels: readonly MetricLabel[];
  readonly scope: MetricScope;
  /** Engines que mandam a métrica; vazio nas de escopo `host` (não dependem do banco). */
  readonly engines: readonly Engine[];
  readonly description: string;
  /** Métrica por objeto: no máximo este número de séries por banco em cada item. */
  readonly maxSeriesPerDatabase?: number;
  /** Escopo host: no máximo este número de séries por servidor em cada item. */
  readonly maxSeriesPerHost?: number;
}

const ALL = ENGINES;

function metric<const N extends string>(
  name: N,
  def: Omit<MetricDefinition, 'name' | 'engines' | 'scope'> & { engines?: readonly Engine[] },
): MetricDefinition & { readonly name: N } {
  return { name, scope: 'instance', engines: def.engines ?? ALL, ...def };
}

/** Métrica do servidor (escopo host, T-121): nome `host_*`, sem engine. */
function hostMetric<const N extends `host_${string}`>(
  name: N,
  def: Omit<MetricDefinition, 'name' | 'engines' | 'scope'>,
): MetricDefinition & { readonly name: N } {
  return {
    name,
    scope: 'host',
    engines: [],
    ...def,
    ...(def.labels.length ? { maxSeriesPerHost: HOST_SERIES_PER_METRIC } : {}),
  };
}

export const METRIC_CATALOG = [
  metric('db_up', {
    type: 'gauge',
    unit: 'bool',
    labels: [],
    description: '1 se o agente conseguiu conectar e consultar a instância nesta coleta; 0 se não.',
  }),
  metric('db_collector_up', {
    type: 'gauge',
    unit: 'bool',
    labels: [],
    description:
      '1 se o coletor (label reservado `collector`) terminou a coleta sem erro; 0 se falhou (timeout, permissão, erro de consulta).',
  }),
  metric('db_connections_total', {
    type: 'gauge',
    unit: 'connections',
    labels: [],
    description:
      'Conexões abertas na instância no momento da coleta. Apesar do sufixo `_total` (nome do documento mestre), é gauge.',
  }),
  metric('db_connections_max', {
    type: 'gauge',
    unit: 'connections',
    labels: [],
    description:
      'Limite de conexões configurado na instância (SQL Server: user connections efetivo; PostgreSQL: max_connections; Oracle: sessions).',
  }),
  metric('db_connections_usable_max', {
    type: 'gauge',
    unit: 'connections',
    labels: [],
    engines: ['sqlserver', 'postgresql'],
    description:
      'Limite de conexões que um login comum (a aplicação) consegue usar: o denominador da DB-004. ' +
      'PostgreSQL: max_connections − superuser_reserved_connections − reserved_connections (reserved_connections só existe a partir do 16; no 15 conta 0). ' +
      'SQL Server: user connections; 0 = sem limite configurado (vale o máximo de 32.767), enviado explicitamente para a regra responder not_applicable. ' +
      'Oracle (sem coletor ainda): o denominador da regra será o maior entre sessions% e processes% de V$RESOURCE_LIMIT, com métricas próprias.',
  }),
  metric('db_active_sessions', {
    type: 'gauge',
    unit: 'sessions',
    labels: ['database'],
    description: 'Sessões executando trabalho no momento da coleta.',
  }),
  metric('db_blocked_sessions', {
    type: 'gauge',
    unit: 'sessions',
    labels: ['database'],
    description: 'Sessões esperando um lock mantido por outra sessão no momento da coleta.',
  }),
  metric('db_deadlocks_total', {
    type: 'counter',
    unit: 'count',
    labels: [],
    description: 'Deadlocks detectados desde o início da instância (ou desde o reset do contador).',
  }),
  metric('db_transactions_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database'],
    description:
      'Transações confirmadas e desfeitas desde o reset do contador. SQL Server: transações iniciadas (Transactions/sec), sem o tempdb.',
  }),
  metric('db_database_size_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['database'],
    description: 'Tamanho alocado do banco (dados + log) em bytes.',
  }),
  metric('db_database_state', {
    type: 'gauge',
    unit: 'count',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Estado do banco dentro da instância, no código de sys.databases.state (DB-016): 0 ONLINE, 1 RESTORING, 2 RECOVERING, 3 RECOVERY_PENDING, 4 SUSPECT, 5 EMERGENCY, 6 OFFLINE. É um código, não uma quantidade.',
  }),
  metric('db_cache_hit_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: [],
    description: 'Proporção de leituras atendidas pelo cache de dados (0 a 1).',
  }),
  metric('db_query_duration_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database'],
    description: 'Duração média das execuções concluídas no intervalo da coleta.',
  }),
  metric('db_wait_duration_ms', {
    type: 'counter',
    unit: 'ms',
    labels: ['wait_class'],
    description:
      'Tempo acumulado de espera por classe de wait desde o reset do contador. ' +
      'PostgreSQL: estimado pelo agente por amostragem de pg_stat_activity.wait_event_type (sessões ativas esperando × tempo entre coletas), zera quando o agente reinicia (T-98).' +
      ' Oracle: V$SYSTEM_EVENT sem a classe Idle, classes do Oracle traduzidas (T-107).',
  }),
  metric('db_cpu_usage_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: [],
    description:
      'Uso de CPU atribuído à instância (0 a 1), sobre todos os processadores que ela enxerga. SQL Server: tempo de CPU do processo (sys.dm_os_sys_info) entre duas coletas.',
  }),
  metric('db_io_read_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['database'],
    description: 'Bytes lidos do disco desde o reset do contador.',
  }),
  metric('db_io_reads_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Operações de leitura em disco desde o reset do contador (SQL Server: num_of_reads, dados e log).',
  }),
  metric('db_io_writes_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Operações de escrita em disco desde o reset do contador (SQL Server: num_of_writes, dados e log).',
  }),
  metric('db_io_read_stall_ms_total', {
    type: 'counter',
    unit: 'ms',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Tempo que as sessões esperaram por leituras em disco (io_stall_read_ms). A latência é a variação disto dividida pela de db_io_reads_total.',
  }),
  metric('db_io_write_stall_ms_total', {
    type: 'counter',
    unit: 'ms',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Tempo que as sessões esperaram por escritas em disco (io_stall_write_ms). A latência é a variação disto dividida pela de db_io_writes_total.',
  }),
  metric('db_batch_requests_total', {
    type: 'counter',
    unit: 'count',
    labels: [],
    engines: ['sqlserver'],
    description:
      'Lotes de comandos recebidos pela instância desde o início dela (Batch Requests/sec, que é acumulado).',
  }),
  metric('db_page_life_expectancy_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: [],
    engines: ['sqlserver'],
    description:
      'Quanto tempo uma página de dados fica na memória sem ser usada antes de sair (Buffer Manager: Page life expectancy).',
  }),
  metric('db_log_used_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Parte usada do log de transações sobre o tamanho atual do arquivo (0 a 1), não sobre o máximo a que ele pode crescer.',
  }),
  metric('db_log_reuse_wait', {
    type: 'gauge',
    unit: 'count',
    labels: ['database'],
    engines: ['sqlserver'],
    description:
      'Por que o espaço do log não é reaproveitado, no código de sys.databases.log_reuse_wait: 0 nada impede, 2 falta backup do log, 4 transação aberta. É um código, não uma quantidade.',
  }),
  metric('db_server_memory_total_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    engines: ['sqlserver'],
    description: 'Memória física do servidor vista pelo SQL Server (sys.dm_os_sys_memory).',
  }),
  metric('db_server_memory_available_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    engines: ['sqlserver'],
    description:
      'Memória física disponível no servidor vista pelo SQL Server (sys.dm_os_sys_memory).',
  }),
  metric('db_volume_size_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['mount'],
    engines: ['sqlserver'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Tamanho de cada volume com arquivo de banco (sys.dm_os_volume_stats); no máximo os 20 com menor parte livre. No Linux o SQL Server não informa o ponto de montagem: o rótulo traz só o tamanho.',
  }),
  metric('db_volume_available_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['mount'],
    engines: ['sqlserver'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Espaço livre do volume para o SQL Server. Mesmos volumes de db_volume_size_bytes.',
  }),
  metric('db_table_stats_modified_rows', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Linhas modificadas desde a última atualização das estatísticas do otimizador da tabela (DB-009). ' +
      'PostgreSQL: pg_stat_user_tables.n_mod_since_analyze, só do banco da conexão, top N por modificações.',
  }),
  metric('db_table_live_rows', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Linhas estimadas da tabela (PostgreSQL: n_live_tup), para relativizar as modificações (DB-009). Mesmas tabelas de db_table_stats_modified_rows.',
  }),
  metric('db_table_stats_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Tempo desde a última atualização das estatísticas da tabela (PostgreSQL: o mais recente entre last_analyze e last_autoanalyze). ' +
      'Ausente quando a tabela nunca foi analisada desde o último reset das estatísticas.',
  }),
  metric('db_table_seq_scans_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Varreduras sequenciais na tabela desde o reset das estatísticas (DB-008). PostgreSQL: pg_stat_user_tables.seq_scan, banco da conexão, top N por linhas lidas em varredura.',
  }),
  metric('db_table_seq_rows_read_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Linhas lidas por varreduras sequenciais na tabela (PostgreSQL: seq_tup_read). Linhas por varredura altas e frequentes sugerem índice faltando (DB-008).',
  }),
  metric('db_table_index_scans_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Buscas por índice na tabela desde o reset das estatísticas (PostgreSQL: idx_scan).',
  }),
  metric('db_table_unused_indexes', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['postgresql'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Índices comuns (nem únicos nem chave primária) da tabela que nunca foram usados desde o reset das estatísticas (PostgreSQL: pg_stat_user_indexes.idx_scan = 0).',
  }),
  metric('db_table_missing_index_uses_total', {
    type: 'counter',
    unit: 'count',
    labels: ['database', 'table'],
    engines: ['sqlserver'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Buscas e varreduras que teriam usado os índices ausentes sugeridos para a tabela, desde o início da instância (SQL Server: sys.dm_db_missing_index_group_stats, top N por ganho estimado; DB-008).',
  }),
  metric('db_table_missing_index_impact_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: ['database', 'table'],
    engines: ['sqlserver'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Maior ganho estimado pelo otimizador entre os índices ausentes sugeridos para a tabela (avg_user_impact ÷ 100).',
  }),
  metric('db_backup_recorded', {
    type: 'gauge',
    unit: 'bool',
    labels: ['database', 'routine'],
    engines: ['sqlserver', 'postgresql', 'oracle'],
    description:
      '1 se há backup (DB-013). SQL Server, por banco (database): completo ou diferencial nos últimos 35 dias do histórico (msdb.dbo.backupset). Oracle, pelo banco inteiro (database): completo ou incremental no histórico do RMAN; não é enviado quando a cópia pode estar sendo feita no banco de reserva. PostgreSQL e Oracle, por rotina (routine): alguma execução com sucesso do script acompanhado pelo agente.',
  }),
  metric('db_backup_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['sqlserver', 'postgresql', 'oracle'],
    description:
      'Tempo desde o último backup. SQL Server: completo ou diferencial do banco; sem nenhum (db_backup_recorded = 0), conta desde a criação do banco ou o início dos 35 dias; bancos de sistema, somente leitura e em Always On não entram. Oracle com RMAN: desde o fim do último completo ou incremental. PostgreSQL e Oracle: desde o fim da última execução com sucesso da rotina; sem nenhuma, desde o cadastro dela.',
  }),
  metric('db_backup_interval_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['postgresql', 'oracle'],
    description:
      'Espera normal entre dois backups. Oracle com RMAN (database): em 9 de cada 10 vezes o seguinte veio antes disso, nos últimos 35 dias; só com três intervalos ou mais. Por rotina (routine): maior espera entre duas execuções, tirada do horário do cron (ex.: só em dias úteis = 72 h, por causa do fim de semana).',
  }),
  metric('db_backup_last_run_ok', {
    type: 'gauge',
    unit: 'bool',
    labels: ['database', 'routine'],
    engines: ['postgresql', 'oracle'],
    description:
      'Oracle com RMAN (database): 0 se o último backup de dados terminou com erro. Por rotina (routine): 0 se a última execução terminada da rotina de backup devolveu código de saída diferente de zero; 1 se deu certo ou se ainda não houve nenhuma.',
  }),
  metric('db_backup_log_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database'],
    engines: ['sqlserver', 'oracle'],
    description:
      'Tempo desde o último backup do log: SQL Server só nos modelos de recuperação FULL e BULK_LOGGED; Oracle só em modo ARCHIVELOG (arquivos de log no RMAN). Sem nenhum, conta como db_backup_age_ms.',
  }),
  metric('db_backup_kind_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'kind'],
    engines: ['oracle'],
    description:
      'Tempo desde o fim do último backup certo de cada tipo (kind): full (completo ou incremental de nível 0), incremental ou log (arquivos de log). Tipo que nunca apareceu no histórico não é enviado. Oracle: V$RMAN_BACKUP_JOB_DETAILS.',
  }),
  metric('db_backup_kind_duration_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'kind'],
    engines: ['oracle'],
    description: 'Duração do último backup certo de cada tipo (kind).',
  }),
  metric('db_backup_kind_interval_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'kind'],
    engines: ['oracle'],
    description:
      'Ritmo observado de cada tipo de backup: em 9 de cada 10 vezes o seguinte veio antes disso. Só com três intervalos ou mais no histórico.',
  }),
  metric('db_backup_failures', {
    type: 'gauge',
    unit: 'count',
    labels: ['database'],
    engines: ['oracle'],
    description: 'Backups de dados que terminaram com erro nas últimas 24 h.',
  }),
  metric('db_standby_count', {
    type: 'gauge',
    unit: 'count',
    labels: [],
    engines: ['oracle'],
    description:
      'Bancos de reserva (standby) conhecidos por este banco; 1 se ele próprio é o de reserva. 0 = consultado e nenhum encontrado (cópia de logs por script próprio, sem Data Guard, não aparece): nunca é problema.',
  }),
  metric('db_standby_lag_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['standby'],
    engines: ['oracle'],
    description:
      'Defasagem do banco de reserva: há quanto tempo são os dados mais novos já aplicados nele. Oracle: APPLIED_SCN ou último log aplicado, visto do principal; V$DATAGUARD_STATS ou o ponto de recuperação dos arquivos, visto do próprio standby.',
  }),
  metric('db_standby_sync_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['standby'],
    engines: ['oracle'],
    description: 'Tempo desde a chegada do último arquivo de log no banco de reserva.',
  }),
  metric('db_standby_interval_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['standby'],
    engines: ['oracle'],
    description:
      'Ritmo observado de chegada dos logs nos últimos 7 dias (em 9 de cada 10 vezes o seguinte veio antes disso). Não é enviado com aplicação em tempo real.',
  }),
  metric('db_standby_planned_delay_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['standby'],
    engines: ['oracle'],
    description:
      'Atraso combinado na configuração do banco de reserva (DELAY). Só é enviado quando existe.',
  }),
  metric('db_standby_destination_ok', {
    type: 'gauge',
    unit: 'bool',
    labels: ['standby'],
    engines: ['oracle'],
    description:
      '1 se o envio de logs para o banco de reserva está válido; 0 com erro, adiado ou desligado.',
  }),
  metric('db_routine_count', {
    type: 'gauge',
    unit: 'count',
    labels: ['database'],
    engines: ['oracle'],
    description:
      'Rotinas agendadas no banco, sem as internas do motor. 0 = consultado e nenhuma encontrada.',
  }),
  metric('db_routine_state', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Situação da rotina agendada (ROUTINE_STATE): 0 desativada, 1 agendada, 2 em execução, 3 parada pelo próprio banco depois de falhas, 4 concluída. Só o nome da rotina é enviado, nunca o comando; as de problema primeiro, até o teto de séries. Oracle: CDB_SCHEDULER_JOBS (Scheduler e DBMS_JOB).',
  }),
  metric('db_routine_last_run_age_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Tempo desde o início da última execução da rotina. Não é enviado se ela nunca rodou.',
  }),
  metric('db_routine_last_run_ok', {
    type: 'gauge',
    unit: 'bool',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      '1 se a última execução terminada da rotina deu certo; 0 se falhou. Execução interrompida não conta.',
  }),
  metric('db_routine_duration_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description: 'Duração da última execução da rotina.',
  }),
  metric('db_routine_next_run_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description: 'Tempo que falta para a próxima execução da rotina.',
  }),
  metric('db_routine_delay_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Quanto a execução prevista já passou da hora sem começar; 0 em dia. Só para rotina agendada.',
  }),
  metric('db_routine_interval_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description: 'Espera entre a última execução e a próxima prevista: o ritmo da rotina.',
  }),
  metric('db_routine_failures', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'routine'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description: 'Execuções da rotina que falharam nas últimas 24 h.',
  }),
  metric('db_statement_executions', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'query_id'],
    engines: ['sqlserver', 'postgresql', 'oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Execuções da consulta no intervalo entre duas coletas lentas (DB-007). Uma série por consulta, pelo id estável do motor (SQL Server: query_hash; PostgreSQL: queryid), nunca pelo texto; só as N de maior tempo no intervalo por banco.',
  }),
  metric('db_statement_duration_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'query_id'],
    engines: ['sqlserver', 'postgresql', 'oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Duração média por execução da consulta no intervalo (SQL Server: total_elapsed_time de sys.dm_exec_query_stats; PostgreSQL: total_exec_time de pg_stat_statements). Base da regressão SQL (DB-007).',
  }),
  metric('db_statement_cpu_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: ['database', 'query_id'],
    engines: ['sqlserver', 'oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'CPU média por execução da consulta no intervalo (SQL Server: total_worker_time). O PostgreSQL não mede CPU por consulta.',
  }),
  metric('db_statement_logical_reads', {
    type: 'gauge',
    unit: 'count',
    labels: ['database', 'query_id'],
    engines: ['sqlserver', 'postgresql', 'oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Leituras lógicas médias por execução da consulta no intervalo (SQL Server: páginas, total_logical_reads; PostgreSQL: blocos de shared buffers lidos ou achados no cache).',
  }),
  metric('db_tablespace_used_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: ['database', 'tablespace', 'contents'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Uso da tablespace em relação ao tamanho máximo, contando o autoextend (Oracle: CDB_TABLESPACE_USAGE_METRICS.USED_PERCENT ÷ 100). Só tablespaces PERMANENT (sem TEMP e UNDO), marcadas com contents="permanent"; só as N mais cheias por contêiner.',
  }),
  metric('db_tablespace_used_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['database', 'tablespace', 'contents'],
    engines: ['oracle'],
    maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE,
    description:
      'Bytes usados na tablespace (Oracle: USED_SPACE × tamanho do bloco). Mesmas tablespaces de db_tablespace_used_ratio.',
  }),
  metric('db_io_write_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['database'],
    description: 'Bytes escritos em disco desde o reset do contador.',
  }),
  // Servidor do agente (escopo host, E09-25, D-22, T-121). Linux primeiro.
  hostMetric('host_cpu_usage_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: [],
    description:
      'Fração do tempo de CPU ocupada (todas as CPUs) desde a coleta anterior, calculada pelo agente.',
  }),
  hostMetric('host_cpu_iowait_ratio', {
    type: 'gauge',
    unit: 'ratio',
    labels: [],
    description:
      'Fração do tempo de CPU parada à espera de E/S (iowait) desde a coleta anterior, calculada pelo agente.',
  }),
  hostMetric('host_load1', {
    type: 'gauge',
    unit: 'count',
    labels: [],
    description: 'Carga média de 1 minuto do sistema operacional (load average).',
  }),
  hostMetric('host_cpu_count', {
    type: 'gauge',
    unit: 'count',
    labels: [],
    description: 'Número de CPUs lógicas disponíveis para o sistema.',
  }),
  hostMetric('host_memory_total_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    description: 'Memória física total.',
  }),
  hostMetric('host_memory_available_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    description: 'Memória disponível para novos processos sem usar swap (Linux: MemAvailable).',
  }),
  hostMetric('host_swap_total_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    description: 'Tamanho total da área de swap (0 sem swap).',
  }),
  hostMetric('host_swap_used_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: [],
    description: 'Swap em uso.',
  }),
  hostMetric('host_filesystem_size_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['mount'],
    description: 'Tamanho do sistema de arquivos, por ponto de montagem.',
  }),
  hostMetric('host_filesystem_available_bytes', {
    type: 'gauge',
    unit: 'bytes',
    labels: ['mount'],
    description:
      'Espaço disponível para usuários sem privilégio, por ponto de montagem (Linux: f_bavail).',
  }),
  hostMetric('host_disk_read_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['device'],
    description: 'Bytes lidos do disco desde o boot, por dispositivo.',
  }),
  hostMetric('host_disk_written_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['device'],
    description: 'Bytes escritos no disco desde o boot, por dispositivo.',
  }),
  hostMetric('host_disk_busy_ms_total', {
    type: 'counter',
    unit: 'ms',
    labels: ['device'],
    description:
      'Tempo com E/S em andamento no disco desde o boot, por dispositivo (Linux: io_ticks de /proc/diskstats).',
  }),
  hostMetric('host_network_received_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['interface'],
    description: 'Bytes recebidos desde o boot, por interface de rede.',
  }),
  hostMetric('host_network_sent_bytes_total', {
    type: 'counter',
    unit: 'bytes',
    labels: ['interface'],
    description: 'Bytes enviados desde o boot, por interface de rede.',
  }),
  hostMetric('host_uptime_ms', {
    type: 'gauge',
    unit: 'ms',
    labels: [],
    description: 'Tempo desde o boot do sistema operacional.',
  }),
] as const;

export type MetricName = (typeof METRIC_CATALOG)[number]['name'];

export const metricNameSchema = z.enum(
  METRIC_CATALOG.map((m) => m.name) as [MetricName, ...MetricName[]],
);

const BY_NAME: ReadonlyMap<string, MetricDefinition> = new Map(
  METRIC_CATALOG.map((m) => [m.name, m]),
);

export function getMetricDefinition(name: string): MetricDefinition | undefined {
  return BY_NAME.get(name);
}

export function isMetricName(name: string): name is MetricName {
  return BY_NAME.has(name);
}

/** Tamanho máximo do valor de um label. */
export const MAX_LABEL_VALUE_LENGTH = 128;
// Sem caracteres de controle; nada de quebra de linha ou tab.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Amostra como o agente envia (API_CONTRACTS §2.3). */
export const metricSampleSchema = z.object({
  name: z.string().min(1).max(100),
  type: metricTypeSchema,
  value: z.number(),
  unit: metricUnitSchema,
  labels: z.record(z.string(), z.string()).default({}),
});
export type MetricSample = z.infer<typeof metricSampleSchema>;

export type MetricSampleIssueCode =
  | 'unknown_metric'
  | 'engine_not_supported'
  | 'scope_mismatch'
  | 'type_mismatch'
  | 'unit_mismatch'
  | 'reserved_label'
  | 'label_not_allowed'
  | 'invalid_label_value'
  | 'invalid_value'
  | 'cardinality_exceeded';

export interface MetricSampleIssue {
  readonly code: MetricSampleIssueCode;
  readonly message: string;
}

function valueIssue(def: MetricDefinition, value: number): string | undefined {
  if (!Number.isFinite(value)) return 'o valor precisa ser um número finito';
  if (value < 0) return 'o valor não pode ser negativo';
  if (def.unit === 'bool' && value !== 0 && value !== 1) return 'o valor precisa ser 0 ou 1';
  if (def.unit === 'ratio' && value > 1) return 'a proporção precisa estar entre 0 e 1';
  return undefined;
}

/**
 * Confere uma amostra contra o catálogo. Lista vazia = amostra válida.
 * Usada pela ingestão (rejeitar) e pelos testes do agente (garantir aderência).
 * `target`: o engine do banco (item de `items`) ou `host` (item da lista `host`, T-121).
 */
export function validateMetricSample(
  sample: MetricSample,
  target: Engine | 'host',
): MetricSampleIssue[] {
  const def = getMetricDefinition(sample.name);
  if (!def) {
    return [{ code: 'unknown_metric', message: `métrica fora do catálogo: ${sample.name}` }];
  }
  const issues: MetricSampleIssue[] = [];
  const scope: MetricScope = target === 'host' ? 'host' : 'instance';
  if (def.scope !== scope) {
    issues.push({
      code: 'scope_mismatch',
      message:
        def.scope === 'host'
          ? `${def.name} é métrica do servidor: vai na lista host do lote, não em items`
          : `${def.name} é métrica de banco: vai em items, não na lista host`,
    });
  } else if (target !== 'host' && !def.engines.includes(target)) {
    issues.push({
      code: 'engine_not_supported',
      message: `${def.name} não é coletada em ${target}`,
    });
  }
  if (sample.type !== def.type) {
    issues.push({
      code: 'type_mismatch',
      message: `${def.name} é ${def.type}, recebido ${sample.type}`,
    });
  }
  if (sample.unit !== def.unit) {
    issues.push({
      code: 'unit_mismatch',
      message: `${def.name} usa a unidade ${def.unit}, recebido ${sample.unit}`,
    });
  }
  const bad = valueIssue(def, sample.value);
  if (bad) issues.push({ code: 'invalid_value', message: `${def.name}: ${bad}` });

  for (const [key, value] of Object.entries(sample.labels)) {
    if ((RESERVED_LABELS as readonly string[]).includes(key)) {
      issues.push({
        code: 'reserved_label',
        message: `o label ${key} é preenchido pela plataforma e não pode ser enviado`,
      });
    } else if (!(def.labels as readonly string[]).includes(key)) {
      issues.push({ code: 'label_not_allowed', message: `${def.name} não aceita o label ${key}` });
    } else if (
      value.length === 0 ||
      value.length > MAX_LABEL_VALUE_LENGTH ||
      CONTROL_CHARS.test(value)
    ) {
      issues.push({
        code: 'invalid_label_value',
        message: `valor inválido no label ${key} (1 a ${MAX_LABEL_VALUE_LENGTH} caracteres, sem caracteres de controle)`,
      });
    }
  }
  return issues;
}

/**
 * Confere o teto de séries por banco (`maxSeriesPerDatabase`) nas amostras de UM item de
 * telemetria. Lista vazia = dentro do limite. Usada pela ingestão (rejeitar) e pelos testes.
 */
export function validateMetricCardinality(samples: readonly MetricSample[]): MetricSampleIssue[] {
  const series = new Map<string, Set<string>>();
  for (const s of samples) {
    const def = getMetricDefinition(s.name);
    const max = def?.maxSeriesPerDatabase ?? def?.maxSeriesPerHost;
    if (max === undefined) continue;
    const key = JSON.stringify([s.name, s.labels.database ?? '']);
    const labels = JSON.stringify(
      Object.keys(s.labels)
        .sort()
        .map((k) => [k, s.labels[k]]),
    );
    let set = series.get(key);
    if (!set) series.set(key, (set = new Set()));
    set.add(labels);
  }
  const issues: MetricSampleIssue[] = [];
  for (const [key, set] of series) {
    const [name, database] = JSON.parse(key) as [string, string];
    const def = getMetricDefinition(name)!;
    const max = (def.maxSeriesPerDatabase ?? def.maxSeriesPerHost)!;
    if (set.size > max) {
      issues.push({
        code: 'cardinality_exceeded',
        message:
          def.scope === 'host'
            ? `${name} tem ${set.size} séries no servidor; máximo ${max}`
            : `${name} tem ${set.size} séries no banco ${database || '(sem banco)'}; máximo ${max} (top N)`,
      });
    }
  }
  return issues;
}
