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
