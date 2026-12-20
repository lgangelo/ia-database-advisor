import 'reflect-metadata';
import { AuthService, type EmailOutbox } from '@advisor/auth';
import { OrganizationsService } from '@advisor/organizations';
import type { Clock, Logger } from '@advisor/core';
import type { HttpMetrics } from '@advisor/monitoring';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type pg from 'pg';
import type { ApiConfig } from './config';
import { AuthController, MeController } from './auth/auth.controller';
import { AuthGuard, CsrfGuard } from './auth/guards';
import { HealthController } from './health/health.controller';
import {
  ClosedOrgsController,
  InvitationsController,
  OrgController,
  OrgsRootController,
} from './orgs/orgs.controller';
import { TenantGuard } from './orgs/tenant.guard';
import { accessLog } from './http/access-log';
import { httpMetrics } from './http/metrics';
import { ProblemFilter } from './http/problem.filter';
import { RateLimitGuard, type RateLimitStore } from './http/rate-limit';
import { requestContext } from './http/request-context';
import {
  AUTH_SERVICE,
  ORGS_SERVICE,
  CLOCK,
  CONFIG,
  LOGGER,
  PG_POOL,
  RATE_LIMIT_STORE,
  REDIS,
  type RedisLike,
} from './tokens';

/** Dependências de infraestrutura injetadas de fora (main.ts em produção, fakes nos testes). */
export interface AppDeps {
  config: ApiConfig;
  logger: Logger;
  pool: pg.Pool;
  redis: RedisLike;
  rateLimitStore: RateLimitStore;
  clock: Clock;
  emailOutbox: EmailOutbox;
  /** Métricas HTTP (E01-24). Ausente: nada é medido (testes que não tratam de métricas). */
  httpMetrics?: HttpMetrics;
  /** Substitui o AuthService real (testes HTTP sem banco). */
  authService?: Pick<AuthService, keyof AuthService>;
  /** Substitui o OrganizationsService real (testes HTTP sem banco). */
  orgsService?: Pick<OrganizationsService, keyof OrganizationsService>;
  /** Controllers/módulos extras (ex.: rotas de teste). */
  extraModules?: DynamicModule[];
}

@Module({})
export class AppModule {
  static forRoot(deps: AppDeps): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: deps.extraModules ?? [],
      controllers: [
        HealthController,
        AuthController,
        MeController,
        OrgsRootController,
        ClosedOrgsController,
        OrgController,
        InvitationsController,
      ],
      providers: [
        { provide: CONFIG, useValue: deps.config },
        { provide: LOGGER, useValue: deps.logger },
        { provide: PG_POOL, useValue: deps.pool },
        { provide: REDIS, useValue: deps.redis },
        { provide: RATE_LIMIT_STORE, useValue: deps.rateLimitStore },
        { provide: CLOCK, useValue: deps.clock },
        {
          provide: AUTH_SERVICE,
          useValue:
            deps.authService ??
            new AuthService({
              pool: deps.pool,
              clock: deps.clock,
              logger: deps.logger,
              outbox: deps.emailOutbox,
              jwtSecret: deps.config.JWT_SECRET,
              appUrl: deps.config.APP_URL,
            }),
        },
        {
          provide: ORGS_SERVICE,
          useValue:
            deps.orgsService ??
            new OrganizationsService({
              pool: deps.pool,
              clock: deps.clock,
              logger: deps.logger,
              outbox: deps.emailOutbox,
              appUrl: deps.config.APP_URL,
            }),
        },
        TenantGuard,
        // Ordem importa: limite de taxa → CSRF → autenticação.
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: CsrfGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
      exports: [CONFIG, LOGGER, PG_POOL, REDIS, CLOCK, AUTH_SERVICE, ORGS_SERVICE],
    };
  }
}

export async function createApp(deps: AppDeps): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(deps), {
    logger: false,
    abortOnError: false,
  });
  const allowed = new Set(deps.config.CORS_ORIGINS);

  app.set('trust proxy', deps.config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(requestContext(deps.config.TRUST_CF_CONNECTING_IP));
  app.use(accessLog(deps.logger));
  if (deps.httpMetrics) app.use(httpMetrics(deps.httpMetrics));
  app.use(helmet());
  app.use(cookieParser());
  app.enableCors({
    origin: (origin, cb) => cb(null, origin === undefined || allowed.has(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: 600,
  });
  app.useGlobalFilters(new ProblemFilter(deps.logger));
  await app.init();
  return app;
}
