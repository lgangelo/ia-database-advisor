/**
 * Defasagem do banco de reserva (DB-017). Sem dependências: a regra e a tela usam a mesma conta.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Limites PROVISÓRIOS (P-73), adaptados ao ritmo de cada banco. Fonte: no log shipping da Microsoft o
 * alerta é de "pelo menos três vezes a frequência" da cópia, e o exemplo da própria documentação usa
 * 45 minutos (erros 14420 e 14421; sp_add_log_shipping_secondary_database).
 */
export const STANDBY_LIMITS = {
  /** Quantas vezes o ritmo observado de chegada dos logs. */
  cycles: 3,
  /** Piso: ritmo curto, ou aplicação em tempo real. */
  minLagMs: 45 * MIN,
  /** Teto: um dia de defasagem merece aviso qualquer que seja o ritmo. */
  maxLagMs: 24 * HOUR,
  /** Quantas vezes o limite para virar alto. */
  highFactor: 2,
} as const;

export interface StandbyReading {
  /** null = não foi possível medir. */
  lagMs: number | null;
  /** Ritmo observado de chegada dos logs; null em tempo real ou sem histórico. */
  intervalMs?: number | null;
  /** Atraso combinado na configuração. */
  plannedDelayMs?: number | null;
}

/** Defasagem a partir da qual é problema (aviso) e a partir da qual é grave (alto). */
export function standbyLimits(
  s: Pick<StandbyReading, 'intervalMs' | 'plannedDelayMs'>,
  limits: { readonly [K in keyof typeof STANDBY_LIMITS]: number } = STANDBY_LIMITS,
): { warnMs: number; highMs: number } {
  const own = Math.min(
    limits.maxLagMs,
    Math.max(limits.minLagMs, (s.intervalMs ?? 0) * limits.cycles),
  );
  const planned = s.plannedDelayMs ?? 0;
  return { warnMs: planned + own, highMs: planned + own * limits.highFactor };
}

export type StandbyState = 'ok' | 'late' | 'very_late' | 'unknown';

export function standbyState(
  s: StandbyReading,
  limits: { readonly [K in keyof typeof STANDBY_LIMITS]: number } = STANDBY_LIMITS,
): StandbyState {
  if (s.lagMs === null) return 'unknown';
  const { warnMs, highMs } = standbyLimits(s, limits);
  return s.lagMs >= highMs ? 'very_late' : s.lagMs >= warnMs ? 'late' : 'ok';
}
