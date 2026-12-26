import { Writable } from 'node:stream';
import type { AuthService, EmailOutbox } from '@advisor/auth';
import type { OrganizationsService } from '@advisor/organizations';
import { FixedClock, createLogger } from '@advisor/core';
import type { HttpMetrics } from '@advisor/monitoring';
import type { PaymentProvider } from '@advisor/payments';
import type { MetricsReader, MetricsWriter } from '@advisor/telemetry';
import type { DynamicModule } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type pg from 'pg';
import { createApp } from '../app';
import { loadApiConfig } from '../config';
import { MemoryRateLimitStore, type RateLimitStore } from '../http/rate-limit';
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
  orgsService?: Pick<OrganizationsService, keyof OrganizationsService>;
  /** Pool real (testes de integração). Padrão: pool falso. */
  pool?: pg.Pool;
  emailOutbox?: EmailOutbox;
  clock?: FixedClock;
  /** Ex.: sem limite nas suítes de integração, que criam muitos usuários do mesmo IP. */
  rateLimitStore?: RateLimitStore;
  httpMetrics?: HttpMetrics;
  metricsWriter?: MetricsWriter;
  /** Leitura de métricas do dashboard (E10-03). */
  metricsReader?: MetricsReader;
  /** Provedor de pagamento com segredo conhecido, para assinar webhooks no teste. */
  paymentProvider?: PaymentProvider;
}

/** Store que nunca limita (só para testes). */
export const unlimitedRateLimitStore: RateLimitStore = {
  hit: async () => ({ count: 1, ttlSec: 60 }),
};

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
    // Chave fixa só de teste (32 bytes em base64).
    AGENT_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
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
    rateLimitStore: opts.rateLimitStore ?? new MemoryRateLimitStore(() => clock.now().getTime()),
    clock,
    emailOutbox: opts.emailOutbox ?? { enqueue: async () => undefined },
    ...(opts.authService ? { authService: opts.authService } : {}),
    ...(opts.orgsService ? { orgsService: opts.orgsService } : {}),
    ...(opts.httpMetrics ? { httpMetrics: opts.httpMetrics } : {}),
    ...(opts.metricsWriter ? { metricsWriter: opts.metricsWriter } : {}),
    ...(opts.metricsReader ? { metricsReader: opts.metricsReader } : {}),
    ...(opts.paymentProvider ? { paymentProvider: opts.paymentProvider } : {}),
    extraModules: opts.extraModules ?? [],
  });
  return { app, logs, state, clock };
}
