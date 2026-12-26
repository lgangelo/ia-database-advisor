/**
 * Ciclo de cada coletor de banco do agente (T-110). O ciclo rápido roda no intervalo da
 * instância (`collection_interval_seconds`); o lento, no mesmo intervalo mas nunca abaixo de
 * `MIN_SLOW_INTERVAL_SECONDS` (`MinSlowInterval` em cada pacote do agente). As duas rodam com
 * jitter (`scheduler.jitter`, padrão ±10%, máximo ±50%) contado a partir do fim da execução
 * anterior. A lista é conferida contra o código Go em `collectors.test.ts`: coletor novo no
 * agente sem entrada aqui faz o teste falhar.
 */
export const MIN_SLOW_INTERVAL_SECONDS = 300;

export type CollectorCycle = 'fast' | 'slow';

export const COLLECTOR_CYCLES: Readonly<Record<string, CollectorCycle>> = {
  'sqlserver.instance': 'fast',
  'sqlserver.sessions': 'fast',
  'sqlserver.waits': 'fast',
  'sqlserver.locks': 'fast',
  'sqlserver.deadlocks': 'fast',
  'sqlserver.performance': 'fast',
  'sqlserver.system': 'fast',
  'sqlserver.transaction_log': 'fast',
  'sqlserver.database_size': 'slow',
  'sqlserver.query_store': 'slow',
  'sqlserver.query_stats': 'slow',
  'sqlserver.missing_indexes': 'slow',
  'sqlserver.backups': 'slow',
  'sqlserver.volumes': 'slow',
  'postgresql.instance': 'fast',
  'postgresql.sessions': 'fast',
  'postgresql.locks': 'fast',
  'postgresql.stat_database': 'fast',
  'postgresql.waits': 'fast',
  'postgresql.database_size': 'slow',
  'postgresql.statements': 'slow',
  'postgresql.query_stats': 'slow',
  'postgresql.table_stats': 'slow',
  'postgresql.table_scans': 'slow',
  'postgresql.backups': 'slow',
  'oracle.instance': 'fast',
  'oracle.sessions': 'fast',
  'oracle.locks': 'fast',
  'oracle.waits': 'fast',
  'oracle.sysstat': 'fast',
  'oracle.con_sysstat': 'fast',
  'oracle.database_size': 'slow',
  'oracle.tablespaces': 'slow',
  'oracle.statements': 'slow',
  'oracle.query_stats': 'slow',
  'oracle.backups': 'slow',
  'oracle.rman': 'slow',
  'oracle.standby': 'slow',
  'oracle.routines': 'slow',
};

/**
 * Intervalo efetivo do coletor, em ms, a partir do intervalo da instância. Coletor fora do
 * mapa (agente mais novo que a plataforma) é tratado como lento: errar para o lado de
 * esperar mais evita falso "coletor parado".
 */
export function collectorIntervalMs(
  collector: string,
  instanceIntervalSeconds: number,
): { cycle: CollectorCycle; intervalMs: number; known: boolean } {
  const known = collector in COLLECTOR_CYCLES;
  const cycle = COLLECTOR_CYCLES[collector] ?? 'slow';
  const seconds =
    cycle === 'slow'
      ? Math.max(instanceIntervalSeconds, MIN_SLOW_INTERVAL_SECONDS)
      : instanceIntervalSeconds;
  return { cycle, intervalMs: seconds * 1000, known };
}
