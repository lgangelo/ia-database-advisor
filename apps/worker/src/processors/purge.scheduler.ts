import type { Logger } from '@advisor/core';
import {
  createPool,
  purgeClosedOrganizations,
  purgeExpiredAuth,
  purgeExpiredIngestionBatches,
  purgeExpiredQueryTexts,
} from '@advisor/database';
import { VictoriaMetricsAdmin } from '@advisor/telemetry';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { LOGGER, WORKER_CONFIG } from '../tokens';
import {
  type OrganizationKeyStore,
  type OrganizationSeriesDeleter,
  purgeOrganizationExternalData,
} from './org-data-purge';

/**
 * Expurgo periódico das organizações encerradas há mais de 30 dias (E01-23, D-12).
 * Roda na partida e a cada PURGE_INTERVAL_MS. Sem DATABASE_URL, fica desligado (com aviso).
 * Para cada organização apagada, apaga também as séries no VictoriaMetrics (sem
 * VICTORIAMETRICS_URL, avisa) e as chaves `adv:{orgId}:*` no Redis, e audita o resultado.
 * Vários workers podem rodar juntos: a função SQL usa um advisory lock e os demais saem.
 * Se o worker subir antes das migrations (função ainda inexistente), avisa e tenta de novo
 * em PENDING_MIGRATION_RETRY_MS, sem esperar a próxima hora.
 */
export const PENDING_MIGRATION_RETRY_MS = 15_000;

/** Erros do PostgreSQL que indicam migration ainda não aplicada. */
const PENDING_MIGRATION_CODES = new Set(['42883', '3F000', '42P01']);

function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

@Injectable()
export class OrganizationPurgeScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private pool: pg.Pool | undefined;
  private timer: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private external: { series?: OrganizationSeriesDeleter; redis?: OrganizationKeyStore } = {};
  private ownedRedis: Redis | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.logger = logger.child({ job: 'organization-purge' });
  }

  onApplicationBootstrap(): void {
    if (!this.config.DATABASE_URL) {
      this.logger.warn('DATABASE_URL ausente: expurgo de organizações encerradas desligado');
      return;
    }
    if (!this.config.VICTORIAMETRICS_URL) {
      this.logger.warn(
        'VICTORIAMETRICS_URL ausente: séries de organizações apagadas ficam até vencer a retenção',
      );
    }
    this.ownedRedis = new Redis(this.config.REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
    });
    this.start(
      createPool({
        connectionString: this.config.DATABASE_URL,
        max: 2,
        applicationName: 'advisor-worker',
      }),
      {
        series: this.config.VICTORIAMETRICS_URL
          ? new VictoriaMetricsAdmin(this.config.VICTORIAMETRICS_URL)
          : undefined,
        redis: this.ownedRedis,
      },
    );
  }

  /** Separado do bootstrap para os testes injetarem um pool falso. */
  start(
    pool: pg.Pool,
    external: { series?: OrganizationSeriesDeleter; redis?: OrganizationKeyStore } = {},
  ): void {
    this.pool = pool;
    this.external = external;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.config.PURGE_INTERVAL_MS);
    this.timer.unref();
  }

  /** Uma execução por vez neste processo; erros são registrados e a próxima rodada tenta de novo. */
  runOnce(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    const pool = this.pool;
    this.running ??= purgeClosedOrganizations(pool)
      .then(async (ids) => {
        if (ids.length) {
          this.logger.info({ organizations: ids }, 'organizações encerradas apagadas');
        }
        // Séries e chaves Redis das organizações apagadas (D-12). Uma por vez; cada falha é
        // registrada e auditada sem impedir as demais.
        for (const orgId of ids) {
          await purgeOrganizationExternalData(
            { pool, logger: this.logger, ...this.external },
            orgId,
          );
        }
        this.logger.info({ purged: ids.length }, 'expurgo de organizações verificado');
        // Recibos de lotes de telemetria com mais de 7 dias (migration 0004).
        const batches = await purgeExpiredIngestionBatches(pool);
        if (batches) this.logger.info({ batches }, 'recibos de telemetria vencidos apagados');
        // Sessões e códigos vencidos há mais de 30 dias (migration 0015).
        const auth = await purgeExpiredAuth(pool);
        if (auth.sessions + auth.emailCodes + auth.passwordCodes > 0) {
          this.logger.info(auth, 'sessões e códigos vencidos apagados');
        }
        // Texto das consultas, com o mesmo prazo das estatísticas (migration 0020, T-179).
        const queryTexts = await purgeExpiredQueryTexts(pool, this.config.VM_RETENTION);
        if (queryTexts) this.logger.info({ queryTexts }, 'textos de consultas vencidos apagados');
      })
      .catch((err: unknown) => {
        if (PENDING_MIGRATION_CODES.has(pgCode(err) ?? '')) {
          this.logger.warn(
            { retryInMs: PENDING_MIGRATION_RETRY_MS },
            'expurgo aguardando migration pendente; nova tentativa em instantes',
          );
          this.retry ??= setTimeout(() => {
            this.retry = undefined;
            void this.runOnce();
          }, PENDING_MIGRATION_RETRY_MS);
          this.retry.unref();
          return;
        }
        this.logger.error(
          { err: err instanceof Error ? { message: err.message } : String(err) },
          'falha no expurgo de organizações',
        );
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    await this.running;
    await this.pool?.end();
    this.ownedRedis?.disconnect();
  }
}
