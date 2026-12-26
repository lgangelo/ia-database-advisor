/**
 * Códigos que o SQL Server informa como número e o agente envia sem traduzir. Sem dependências: a
 * regra de diagnóstico e a tela usam os mesmos nomes.
 */

/** `sys.databases.state` (métrica `db_database_state`, DB-016). */
export const SQLSERVER_DATABASE_STATE = {
  ONLINE: 0,
  RESTORING: 1,
  RECOVERING: 2,
  RECOVERY_PENDING: 3,
  SUSPECT: 4,
  EMERGENCY: 5,
  OFFLINE: 6,
} as const;
export type SqlServerDatabaseState = keyof typeof SQLSERVER_DATABASE_STATE;

/** Nome do estado; código desconhecido (versão nova) → null. */
export function sqlServerDatabaseState(code: number): SqlServerDatabaseState | null {
  const found = Object.entries(SQLSERVER_DATABASE_STATE).find(([, v]) => v === code);
  return found ? (found[0] as SqlServerDatabaseState) : null;
}

/** `sys.databases.log_reuse_wait` (métrica `db_log_reuse_wait`): o que impede reaproveitar o log. */
const LOG_REUSE_WAIT: Readonly<Record<number, string>> = {
  1: 'espera o próximo checkpoint',
  2: 'falta o backup do log',
  3: 'há um backup ou uma restauração em andamento',
  4: 'há uma transação aberta',
  5: 'espera o espelhamento',
  6: 'espera a replicação',
  7: 'há um snapshot sendo criado',
  8: 'há uma leitura do log em andamento',
  9: 'espera uma réplica do grupo de disponibilidade',
  13: 'espera a gravação das páginas mais antigas',
  16: 'espera o checkpoint das tabelas em memória',
};

/** Motivo em linguagem comum; null = nada impede, ou motivo interno do SQL Server sem ação. */
export const logReuseText = (code: number): string | null => LOG_REUSE_WAIT[code] ?? null;
