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
  /** Rotina por script: atraso tolerado além do intervalo esperado dela. */
  slackMs: 2 * HOUR,
  /** Log com ritmo observado: quantas vezes o ritmo dele até avisar (nunca além de maxLogAgeMs). */
  logCycles: 3,
} as const;

export interface BackupReading {
  /** Há backup completo ou diferencial no histórico lido. */
  recorded: boolean;
  /** Tempo desde o último; sem nenhum, desde a criação do banco ou o início do histórico. */
  ageMs: number;
  /** null = sem backup de log (modelo SIMPLE; Oracle fora do modo ARCHIVELOG). */
  logAgeMs: number | null;
  /** Ritmo observado do backup de log (Oracle, RMAN); null sem histórico. */
  logIntervalMs?: number | null;
  /** Rotina por script: maior espera normal entre execuções. Oracle com RMAN: ritmo observado. */
  intervalMs?: number | null;
  /** Rotina por script ou RMAN: a última execução terminou bem. */
  lastRunOk?: boolean | null;
}

export type BackupState = 'ok' | 'new' | 'missing' | 'old' | 'failed' | 'late' | 'log';

/** Quanto o log pode ficar sem backup: 3 vezes o ritmo observado, entre a folga e o limite fixo. */
export function backupLogLimitMs(
  logIntervalMs: number | null | undefined,
  limits: { readonly [K in keyof typeof BACKUP_LIMITS]: number } = BACKUP_LIMITS,
): number {
  if (!logIntervalMs) return limits.maxLogAgeMs;
  return Math.min(limits.maxLogAgeMs, Math.max(limits.slackMs, logIntervalMs * limits.logCycles));
}

export function backupState(
  b: BackupReading,
  limits: { readonly [K in keyof typeof BACKUP_LIMITS]: number } = BACKUP_LIMITS,
): BackupState {
  // A rotina por script traz o próprio prazo; sem ela, vale a rotina diária.
  const maxLossMs = b.intervalMs ? b.intervalMs + limits.slackMs : limits.maxLossMs;
  const failed = b.lastRunOk === false;
  // Banco recém-criado: a rotina ainda não teve tempo de passar por ele.
  if (!b.recorded) return b.ageMs >= maxLossMs ? 'missing' : failed ? 'failed' : 'new';
  // Backup mensal não é antigo com 8 dias: o prazo dele manda.
  if (b.ageMs >= Math.max(limits.highAgeMs, b.intervalMs ? maxLossMs : 0)) return 'old';
  if (failed) return 'failed';
  if (Math.min(b.ageMs, b.logAgeMs ?? Infinity) >= maxLossMs) return 'late';
  if (b.logAgeMs !== null && b.logAgeMs >= backupLogLimitMs(b.logIntervalMs, limits)) return 'log';
  return 'ok';
}
