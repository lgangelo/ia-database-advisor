/**
 * Portas de limite usadas pela ingestão. Produção: Redis (adaptadores na api), chaves prefixadas
 * pela organização (`adv:{orgId}:...`).
 */

/** Janela fixa (mesmo formato do limitador de taxa da API). */
export interface CounterStore {
  hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }>;
}

/**
 * Controle de cardinalidade: quantas séries distintas um banco pode ter numa janela de 24 h.
 * `admit` devolve as chaves aceitas (as já conhecidas sempre passam; as novas, até o limite).
 * A contagem é aproximada sob concorrência (dois lotes ao mesmo tempo podem passar do limite por
 * poucas séries); o objetivo é conter explosão de cardinalidade, não contar com exatidão.
 */
export interface SeriesLimiter {
  admit(scopeKey: string, seriesKeys: string[], limit: number): Promise<Set<string>>;
}

export function seriesScopeKey(orgId: string, instanceId: string, day: string): string {
  return `adv:${orgId}:series:${instanceId}:${day}`;
}

/** Séries de métricas do servidor (host_*, T-121), contadas por agente e por dia. */
export function hostSeriesScopeKey(orgId: string, agentId: string, day: string): string {
  return `adv:${orgId}:host-series:${agentId}:${day}`;
}

export class MemorySeriesLimiter implements SeriesLimiter {
  private readonly sets = new Map<string, Set<string>>();

  async admit(scopeKey: string, seriesKeys: string[], limit: number): Promise<Set<string>> {
    const known = this.sets.get(scopeKey) ?? new Set<string>();
    this.sets.set(scopeKey, known);
    const admitted = new Set<string>();
    for (const key of seriesKeys) {
      if (known.has(key)) admitted.add(key);
      else if (known.size < limit) {
        known.add(key);
        admitted.add(key);
      }
    }
    return admitted;
  }
}

export class MemoryCounterStore implements CounterStore {
  private readonly counts = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }> {
    const t = this.now();
    const b = this.counts.get(key);
    if (!b || b.resetAt <= t) {
      this.counts.set(key, { count: 1, resetAt: t + windowSec * 1000 });
      return { count: 1, ttlSec: windowSec };
    }
    b.count += 1;
    return { count: b.count, ttlSec: Math.ceil((b.resetAt - t) / 1000) };
  }
}
