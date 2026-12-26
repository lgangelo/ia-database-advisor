/**
 * Situação do backup de um banco (DB-013). Sem dependências: a regra de diagnóstico e a tela usam
 * a mesma conta, para nunca discordarem.
 */

const HOUR = 60 * 60_000;

/** O agente olha 35 dias do histórico (agent/scripts/sqlserver/backups.sql). */
export const BACKUP_HISTORY_MS = 35 * 24 * HOUR;

/** A idade bateu no início do histórico lido (1 min de folga para o arredondamento). */
export const beyondBackupHistory = (ageMs: number) => ageMs >= BACKUP_HISTORY_MS - 60_000;

export const BACKUP_LIMITS = {
  /** Sem backup completo ou diferencial há tanto tempo → alto. */
  highAgeMs: 7 * 24 * HOUR,
  /** Sem backup de nenhum tipo há tanto tempo: tudo o que mudou depois dele se perderia. */
  maxLossMs: 26 * HOUR,
  /** Modelo FULL ou BULK_LOGGED sem backup do log: a perda e o tamanho do log crescem. */
  maxLogAgeMs: 24 * HOUR,
} as const;

export interface BackupReading {
  /** Há backup completo ou diferencial no histórico lido. */
  recorded: boolean;
  /** Tempo desde o último; sem nenhum, desde a criação do banco ou o início do histórico. */
  ageMs: number;
  /** null = modelo SIMPLE, que não tem backup de log. */
  logAgeMs: number | null;
}

export type BackupState = 'ok' | 'new' | 'missing' | 'old' | 'late' | 'log';

export function backupState(
  b: BackupReading,
  limits: { readonly [K in keyof typeof BACKUP_LIMITS]: number } = BACKUP_LIMITS,
): BackupState {
  // Banco recém-criado: a rotina ainda não teve tempo de passar por ele.
  if (!b.recorded) return b.ageMs >= limits.maxLossMs ? 'missing' : 'new';
  if (b.ageMs >= limits.highAgeMs) return 'old';
  if (Math.min(b.ageMs, b.logAgeMs ?? Infinity) >= limits.maxLossMs) return 'late';
  if (b.logAgeMs !== null && b.logAgeMs >= limits.maxLogAgeMs) return 'log';
  return 'ok';
}
