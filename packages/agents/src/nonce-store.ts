/**
 * Registro de nonces já vistos (anti-replay, T-31). `claim` devolve `false` se o nonce já foi usado
 * dentro do TTL. Produção: Redis (`SET NX EX`), chave prefixada pela organização.
 */
export interface NonceStore {
  claim(key: string, ttlSec: number): Promise<boolean>;
}

/** Chave Redis do nonce (prefixo por organização — API_CONTRACTS §3). */
export function nonceKey(orgId: string, agentId: string, nonce: string): string {
  return `adv:${orgId}:agent-nonce:${agentId}:${nonce}`;
}

/** Testes e desenvolvimento sem Redis. */
export class MemoryNonceStore implements NonceStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  async claim(key: string, ttlSec: number): Promise<boolean> {
    const t = this.now();
    const until = this.seen.get(key);
    if (until !== undefined && until > t) return false;
    this.seen.set(key, t + ttlSec * 1000);
    return true;
  }
}
