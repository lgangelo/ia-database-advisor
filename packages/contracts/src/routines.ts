/**
 * Rotinas agendadas no banco (DB-018, T-172). Formato comum: hoje o Scheduler e o DBMS_JOB do Oracle;
 * o SQL Server Agent pode usar os mesmos códigos e métricas. Sem dependências: a regra e a tela usam a
 * mesma conta.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Valores de `db_routine_state` (agent/scripts/oracle/routines.sql). */
export const ROUTINE_STATE = {
  DISABLED: 0,
  SCHEDULED: 1,
  RUNNING: 2,
  /** O próprio banco parou a rotina depois de falhas. */
  BROKEN: 3,
  COMPLETED: 4,
} as const;

/** Limites PROVISÓRIOS do atraso (P-73), proporcionais ao ritmo da rotina. */
export const ROUTINE_LIMITS = {
  /** Parte do intervalo que a rotina pode atrasar. */
  lateShare: 0.5,
  minLateMs: 15 * MIN,
  maxLateMs: 2 * HOUR,
  /** Atraso grave: um dia, ou um ciclo inteiro se ele for maior. */
  veryLateMs: 24 * HOUR,
} as const;

export interface RoutineReading {
  /** Código de ROUTINE_STATE. */
  state: number;
  /** null = nunca terminou uma execução, ou o histórico não a guarda mais. */
  lastRunOk: boolean | null;
  /** Quanto passou da hora prevista; null se não está agendada. */
  delayMs: number | null;
  intervalMs: number | null;
}

export type RoutineCondition =
  | 'broken'
  | 'failed'
  | 'very_late'
  | 'late'
  | 'running'
  | 'ok'
  | 'waiting'
  | 'completed'
  | 'disabled';

/** Atraso tolerado: metade do intervalo, entre 15 min e 2 h. Sem intervalo conhecido, 2 h. */
export function routineLateLimitMs(
  intervalMs: number | null,
  limits: { readonly [K in keyof typeof ROUTINE_LIMITS]: number } = ROUTINE_LIMITS,
): number {
  if (intervalMs === null) return limits.maxLateMs;
  return Math.min(limits.maxLateMs, Math.max(limits.minLateMs, intervalMs * limits.lateShare));
}

/** Situação da rotina, da pior para a melhor. Desativada é neutra, mesmo que a última execução tenha falhado. */
export function routineCondition(
  r: RoutineReading,
  limits: { readonly [K in keyof typeof ROUTINE_LIMITS]: number } = ROUTINE_LIMITS,
): RoutineCondition {
  if (r.state === ROUTINE_STATE.DISABLED) return 'disabled';
  if (r.state === ROUTINE_STATE.BROKEN) return 'broken';
  const delay = r.delayMs ?? 0;
  if (delay >= Math.max(limits.veryLateMs, r.intervalMs ?? 0)) return 'very_late';
  if (r.lastRunOk === false) return 'failed';
  if (delay >= routineLateLimitMs(r.intervalMs, limits)) return 'late';
  if (r.state === ROUTINE_STATE.RUNNING) return 'running';
  if (r.state === ROUTINE_STATE.COMPLETED) return 'completed';
  return r.lastRunOk === null ? 'waiting' : 'ok';
}

const ORDER: readonly RoutineCondition[] = [
  'broken',
  'very_late',
  'failed',
  'late',
  'running',
  'ok',
  'waiting',
  'completed',
  'disabled',
];
/** As que precisam de atenção primeiro. */
export const routineRank = (c: RoutineCondition) => ORDER.indexOf(c);
export const isRoutineProblem = (c: RoutineCondition) =>
  ORDER.indexOf(c) < ORDER.indexOf('running');
