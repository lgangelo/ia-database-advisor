import { AppError } from '@advisor/core';
import { Controller, Get, Inject } from '@nestjs/common';
import type pg from 'pg';
import { Public } from '../auth/guards';
import { PG_POOL, REDIS, type RedisLike } from '../tokens';

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@Public()
@Controller('health')
export class HealthController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pick<pg.Pool, 'query'>,
    @Inject(REDIS) private readonly redis: RedisLike,
  ) {}

  /** O processo está de pé (não verifica dependências). */
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Pronto para receber tráfego: PostgreSQL e Redis respondendo. */
  @Get('ready')
  async ready(): Promise<{ status: 'ok'; checks: Record<string, 'ok'> }> {
    const results = await Promise.allSettled([
      withTimeout(this.pool.query('SELECT 1'), 2000),
      withTimeout(this.redis.ping(), 2000),
    ]);
    const [db, redis] = results;
    if (db.status === 'rejected' || redis.status === 'rejected') {
      throw new AppError(
        'unavailable',
        'DEPENDENCY_UNAVAILABLE',
        `Dependências indisponíveis: ${[
          db.status === 'rejected' && 'postgres',
          redis.status === 'rejected' && 'redis',
        ]
          .filter(Boolean)
          .join(', ')}`,
      );
    }
    return { status: 'ok', checks: { postgres: 'ok', redis: 'ok' } };
  }
}
