import type { NonceStore } from '@advisor/agents';
import type { SeriesLimiter } from '@advisor/telemetry';

/** Subconjunto do ioredis usado aqui (facilita teste sem Redis). */
export interface RedisForAgents {
  set(key: string, value: string, mode: 'EX', seconds: number, flag: 'NX'): Promise<'OK' | null>;
  smismember(key: string, ...members: string[]): Promise<number[]>;
  scard(key: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

/** Anti-replay: `SET key 1 EX ttl NX` — só o primeiro com o mesmo nonce consegue. */
export class RedisNonceStore implements NonceStore {
  constructor(private readonly redis: Pick<RedisForAgents, 'set'>) {}

  async claim(key: string, ttlSec: number): Promise<boolean> {
    return (await this.redis.set(key, '1', 'EX', ttlSec, 'NX')) === 'OK';
  }
}

/**
 * Cardinalidade por banco em 24 h: conjunto Redis com o hash de cada série. Séries já conhecidas
 * passam sempre; as novas entram até o limite (aproximado sob concorrência — ver telemetry/limits).
 */
export class RedisSeriesLimiter implements SeriesLimiter {
  constructor(private readonly redis: Omit<RedisForAgents, 'set'>) {}

  async admit(scopeKey: string, seriesKeys: string[], limit: number): Promise<Set<string>> {
    if (!seriesKeys.length) return new Set();
    const known = await this.redis.smismember(scopeKey, ...seriesKeys);
    const admitted = new Set<string>();
    const fresh: string[] = [];
    seriesKeys.forEach((k, i) => (known[i] ? admitted.add(k) : fresh.push(k)));
    const room = Math.max(0, limit - (await this.redis.scard(scopeKey)));
    const accepted = fresh.slice(0, room);
    if (accepted.length) {
      await this.redis.sadd(scopeKey, ...accepted);
      await this.redis.expire(scopeKey, 26 * 60 * 60);
    }
    for (const k of accepted) admitted.add(k);
    return admitted;
  }
}
