import type { Engine, MetricName } from '../metrics/catalog';

/**
 * Qual coletor do agente envia cada métrica, por engine (E10-11, T-120). Serve à tela
 * "Últimas coletas" para dizer POR QUE uma métrica não chegou: se o coletor que a envia falhou,
 * está desativado ou nunca rodou. `db_collector_up` sai de todos os coletores e não está aqui.
 *
 * Conferido contra o código Go em `metric-sources.test.ts`: o conjunto de métricas de cada
 * engine precisa ser igual ao que o pacote do agente emite, e todo coletor precisa existir em
 * `COLLECTOR_CYCLES`. Métrica do catálogo que a engine aceita mas nenhum coletor envia ainda
 * (ex.: CPU no PostgreSQL) aparece na tela como "o agente ainda não coleta nesta engine".
 *
 * O backup do Oracle tem dois caminhos (RMAN e rotina por script) com as mesmas métricas: vale o
 * primeiro da lista.
 */
export const METRIC_SOURCES: Readonly<
  Record<Engine, Readonly<Record<string, readonly MetricName[]>>>
> = {
  sqlserver: {
    'sqlserver.instance': ['db_up', 'db_database_state'],
    'sqlserver.sessions': [
      'db_active_sessions',
      'db_connections_total',
      'db_connections_max',
      'db_connections_usable_max',
    ],
    'sqlserver.waits': ['db_wait_duration_ms'],
    'sqlserver.locks': ['db_blocked_sessions'],
    'sqlserver.deadlocks': ['db_deadlocks_total'],
    'sqlserver.performance': [
      'db_transactions_total',
      'db_batch_requests_total',
      'db_cache_hit_ratio',
      'db_page_life_expectancy_ms',
    ],
    'sqlserver.system': [
      'db_cpu_usage_ratio',
      'db_server_memory_total_bytes',
      'db_server_memory_available_bytes',
    ],
    'sqlserver.transaction_log': ['db_log_used_ratio', 'db_log_reuse_wait'],
    'sqlserver.database_size': [
      'db_database_size_bytes',
      'db_io_read_bytes_total',
      'db_io_write_bytes_total',
      'db_io_reads_total',
      'db_io_writes_total',
      'db_io_read_stall_ms_total',
      'db_io_write_stall_ms_total',
    ],
    'sqlserver.query_store': ['db_query_duration_ms'],
    'sqlserver.query_stats': [
      'db_statement_executions',
      'db_statement_duration_ms',
      'db_statement_cpu_ms',
      'db_statement_logical_reads',
    ],
    'sqlserver.missing_indexes': [
      'db_table_missing_index_uses_total',
      'db_table_missing_index_impact_ratio',
    ],
    'sqlserver.volumes': ['db_volume_size_bytes', 'db_volume_available_bytes'],
    'sqlserver.backups': ['db_backup_recorded', 'db_backup_age_ms', 'db_backup_log_age_ms'],
  },
  postgresql: {
    'postgresql.instance': ['db_up'],
    'postgresql.sessions': [
      'db_active_sessions',
      'db_connections_total',
      'db_connections_max',
      'db_connections_usable_max',
    ],
    'postgresql.locks': ['db_blocked_sessions'],
    'postgresql.stat_database': [
      'db_transactions_total',
      'db_io_read_bytes_total',
      'db_deadlocks_total',
      'db_cache_hit_ratio',
    ],
    'postgresql.waits': ['db_wait_duration_ms'],
    'postgresql.database_size': ['db_database_size_bytes'],
    'postgresql.statements': ['db_query_duration_ms'],
    // O pg_stat_statements não mede CPU por consulta: db_statement_cpu_ms não existe aqui.
    'postgresql.query_stats': [
      'db_statement_executions',
      'db_statement_duration_ms',
      'db_statement_logical_reads',
    ],
    'postgresql.table_stats': [
      'db_table_stats_modified_rows',
      'db_table_live_rows',
      'db_table_stats_age_ms',
    ],
    'postgresql.table_scans': [
      'db_table_seq_scans_total',
      'db_table_seq_rows_read_total',
      'db_table_index_scans_total',
      'db_table_unused_indexes',
    ],
    'postgresql.backups': [
      'db_backup_recorded',
      'db_backup_age_ms',
      'db_backup_interval_ms',
      'db_backup_last_run_ok',
    ],
  },
  oracle: {
    'oracle.instance': ['db_up'],
    'oracle.sessions': ['db_active_sessions', 'db_connections_total', 'db_connections_max'],
    'oracle.locks': ['db_blocked_sessions'],
    'oracle.waits': ['db_wait_duration_ms'],
    'oracle.sysstat': ['db_deadlocks_total', 'db_cache_hit_ratio', 'db_cpu_usage_ratio'],
    'oracle.con_sysstat': [
      'db_transactions_total',
      'db_io_read_bytes_total',
      'db_io_write_bytes_total',
    ],
    'oracle.database_size': ['db_database_size_bytes'],
    'oracle.tablespaces': ['db_tablespace_used_ratio', 'db_tablespace_used_bytes'],
    'oracle.statements': ['db_query_duration_ms'],
    'oracle.query_stats': [
      'db_statement_executions',
      'db_statement_duration_ms',
      'db_statement_cpu_ms',
      'db_statement_logical_reads',
    ],
    // Antes de oracle.backups: as métricas em comum explicam-se pelo RMAN, o caminho normal no Oracle.
    'oracle.rman': [
      'db_backup_recorded',
      'db_backup_age_ms',
      'db_backup_log_age_ms',
      'db_backup_interval_ms',
      'db_backup_last_run_ok',
      'db_backup_kind_age_ms',
      'db_backup_kind_duration_ms',
      'db_backup_kind_interval_ms',
      'db_backup_failures',
    ],
    'oracle.standby': [
      'db_standby_count',
      'db_standby_lag_ms',
      'db_standby_sync_age_ms',
      'db_standby_interval_ms',
      'db_standby_planned_delay_ms',
      'db_standby_destination_ok',
    ],
    'oracle.routines': [
      'db_routine_count',
      'db_routine_state',
      'db_routine_last_run_age_ms',
      'db_routine_last_run_ok',
      'db_routine_duration_ms',
      'db_routine_next_run_ms',
      'db_routine_delay_ms',
      'db_routine_interval_ms',
      'db_routine_failures',
    ],
    'oracle.backups': [
      'db_backup_recorded',
      'db_backup_age_ms',
      'db_backup_interval_ms',
      'db_backup_last_run_ok',
    ],
  },
};

/** Coletor que envia a métrica nesta engine; `null` se nenhum coletor do agente a envia ainda. */
export function metricSource(engine: Engine, metric: MetricName): string | null {
  for (const [collector, metrics] of Object.entries(METRIC_SOURCES[engine])) {
    if (metrics.includes(metric)) return collector;
  }
  return null;
}
