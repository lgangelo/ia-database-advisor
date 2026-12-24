import { AppError, ipRateLimitKey } from '@advisor/core';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ErrorCodes } from '@advisor/contracts';
import { RATE_LIMIT_STORE } from '../tokens';

/** Janela fixa: conta acertos por chave dentro de `windowSec`. */
export interface RateLimitStore {
  hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }>;
}

/** Subconjunto do MULTI do ioredis usado pelo limitador. */
interface RedisMulti {
  incr(key: string): RedisMulti;
  expire(key: string, seconds: number, mode: 'NX'): RedisMulti;
  ttl(key: string): RedisMulti;
  exec(): Promise<[Error | null, unknown][] | null>;
}

/** Implementação Redis (produção): INCR + EXPIRE atômicos via MULTI. */
export class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly redis: { multi(): RedisMulti }) {}

  async hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }> {
    const res = await this.redis.multi().incr(key).expire(key, windowSec, 'NX').ttl(key).exec();
    const count = Number(res?.[0]?.[1] ?? 0);
    const ttl = Number(res?.[2]?.[1] ?? windowSec);
    return { count, ttlSec: ttl > 0 ? ttl : windowSec };
  }
}

/** Implementação em memória (testes e desenvolvimento sem Redis). */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }> {
    const t = this.now();
    const b = this.buckets.get(key);
    if (!b || b.resetAt <= t) {
      this.buckets.set(key, { count: 1, resetAt: t + windowSec * 1000 });
      return { count: 1, ttlSec: windowSec };
    }
    b.count += 1;
    return { count: b.count, ttlSec: Math.ceil((b.resetAt - t) / 1000) };
  }
}

export interface RateLimitRule {
  /** Nome da regra (entra na chave do Redis). */
  name: string;
  limit: number;
  windowSec: number;
}

export const RATE_LIMIT_KEY = 'advisor:rate-limit';
export const RateLimit = (rule: RateLimitRule) => SetMetadata(RATE_LIMIT_KEY, rule);

/** Limite padrão para qualquer rota sem regra própria. */
export const DEFAULT_RATE_LIMIT: RateLimitRule = { name: 'default', limit: 300, windowSec: 60 };

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const rule =
      this.reflector.getAllAndOverride<RateLimitRule | undefined>(RATE_LIMIT_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]) ?? DEFAULT_RATE_LIMIT;
    const req = ctx.switchToHttp().getRequest<Request>();
    // IPv6 conta pelo /64: um cliente costuma ter o prefixo inteiro e trocaria de endereço a cada tentativa.
    const key = `adv:rl:${rule.name}:${ipRateLimitKey(req.clientIp)}`;
    const { count, ttlSec } = await this.store.hit(key, rule.windowSec);
    if (count > rule.limit) {
      throw new AppError(
        'rate_limited',
        ErrorCodes.RATE_LIMITED,
        'Muitas requisições. Tente novamente mais tarde.',
        {
          retryAfterSec: ttlSec,
        },
      );
    }
    return true;
  }
}
