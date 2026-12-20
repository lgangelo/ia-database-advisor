import { Writable } from 'node:stream';
import type { AuthService, EmailOutbox } from '@advisor/auth';
import { FixedClock, createLogger } from '@advisor/core';
import type { DynamicModule } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type pg from 'pg';
import { createApp } from '../app';
import { loadApiConfig } from '../config';
import { MemoryRateLimitStore } from '../http/rate-limit';
import type { RedisLike } from '../tokens';

export interface Harness {
  app: NestExpressApplication;
  logs: Record<string, unknown>[];
  state: { dbUp: boolean; redisUp: boolean };
  clock: FixedClock;
}

export interface StartOptions {
  extraModules?: DynamicModule[];
  env?: Record<string, string>;
  /** AuthService falso (testes HTTP sem banco). */
  authService?: Pick<AuthService, keyof AuthService>;
  /** Pool real (testes de integração). Padrão: pool falso. */
  pool?: pg.Pool;
  emailOutbox?: EmailOutbox;
  clock?: FixedClock;
}

/** Sobe a API com dependências controladas (sem Redis; PostgreSQL falso salvo se `pool` for passado). */
export async function startTestApp(opts: StartOptions = {}): Promise<Harness> {
  const logs: Record<string, unknown>[] = [];
  const state = { dbUp: true, redisUp: true };
  const clock = opts.clock ?? new FixedClock('2026-12-20T12:00:00Z');
  const destination = new Writable({
    write(chunk, _e, cb) {
      logs.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  const config = loadApiConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: 'postgres://u:p@localhost:5432/advisor_test',
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGINS: 'http://app.localhost',
    JWT_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
    APP_URL: 'http://app.localhost',
    COOKIE_SECURE: 'true',
    ...opts.env,
  });
  const pool =
    opts.pool ??
    ({
      query: async () => {
        if (!state.dbUp) throw new Error('db down');
        return { rows: [] };
      },
    } as unknown as pg.Pool);
  const redis: RedisLike = {
    ping: async () => {
      if (!state.redisUp) throw new Error('redis down');
      return 'PONG';
    },
  };
  const app = await createApp({
    config,
    logger: createLogger({ name: 'api-test', destination }),
    pool,
    redis,
    rateLimitStore: new MemoryRateLimitStore(() => clock.now().getTime()),
    clock,
    emailOutbox: opts.emailOutbox ?? { enqueue: async () => undefined },
    ...(opts.authService ? { authService: opts.authService } : {}),
    extraModules: opts.extraModules ?? [],
  });
  return { app, logs, state, clock };
}
