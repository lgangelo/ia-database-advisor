import type { Logger } from '@advisor/core';
import { createPool, purgeClosedOrganizations } from '@advisor/database';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { LOGGER, WORKER_CONFIG } from '../tokens';

/**
 * Expurgo periódico das organizações encerradas há mais de 30 dias (E01-23, D-12).
 * Roda na partida e a cada PURGE_INTERVAL_MS. Sem DATABASE_URL, fica desligado (com aviso).
 * Vários workers podem rodar juntos: a função SQL usa um advisory lock e os demais saem.
 */
@Injectable()
export class OrganizationPurgeScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private pool: pg.Pool | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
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
    this.pool = createPool({
      connectionString: this.config.DATABASE_URL,
      max: 2,
      applicationName: 'advisor-worker',
    });
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.config.PURGE_INTERVAL_MS);
    this.timer.unref();
  }

  /** Uma execução por vez neste processo; erros são registrados e a próxima rodada tenta de novo. */
  runOnce(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.running ??= purgeClosedOrganizations(this.pool)
      .then((ids) => {
        if (ids.length) {
          this.logger.info({ organizations: ids }, 'organizações encerradas apagadas');
        }
      })
      .catch((err: unknown) => {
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
    await this.running;
    await this.pool?.end();
  }
}
