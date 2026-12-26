import { BillingNoticeDispatcher, BillingService, processDueEvents } from '@advisor/billing';
import { type Logger, systemClock } from '@advisor/core';
import { createPool } from '@advisor/database';
import { recalculateEntitlements } from '@advisor/entitlements';
import { EMAIL_QUEUE, enqueueEmail, queueOptions } from '@advisor/notifications';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { LOGGER, WORKER_CONFIG } from '../tokens';

export interface BillingRound {
  events(): Promise<number>;
  dueOrganizations(): Promise<string[]>;
  advance(orgId: string): Promise<string[]>;
  notices(): Promise<number>;
}

/**
 * Uma rodada: primeiro os pagamentos recebidos, depois o tempo. Nessa ordem, quem pagou no último
 * minuto não é suspenso. A falha de uma organização não segura as outras.
 */
export async function runBillingRound(round: BillingRound, logger: Logger): Promise<void> {
  const step = async (what: string, fn: () => Promise<unknown>, extra: object = {}) => {
    try {
      return await fn();
    } catch (err) {
      logger.error(
        { ...extra, err: { message: err instanceof Error ? err.message : String(err) } },
        `falha na cobrança: ${what}`,
      );
      return undefined;
    }
  };
  const events = await step('pagamentos', () => round.events());
  const due = ((await step('vencimentos', () => round.dueOrganizations())) ?? []) as string[];
  for (const orgId of due) {
    const steps = await step('organização', () => round.advance(orgId), { orgId });
    if (steps) logger.info({ orgId, steps }, 'assinatura avançou');
  }
  const notices = await step('avisos', () => round.notices());
  if (events || notices) logger.info({ events, notices }, 'cobrança processada');
}

/** Vida da assinatura pelo tempo e pelos pagamentos (docs/BILLING.md), a cada BILLING_INTERVAL_MS. */
@Injectable()
export class BillingScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private pool: pg.Pool | undefined;
  private queue: Queue | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private round: BillingRound | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.logger = logger.child({ component: 'billing' });
  }

  onApplicationBootstrap(): void {
    const { DATABASE_URL, APP_URL, REDIS_URL, QUEUE_PREFIX, BILLING_INTERVAL_MS } = this.config;
    if (!DATABASE_URL || !APP_URL) {
      this.logger.warn('DATABASE_URL ou APP_URL ausente: cobrança desligada');
      return;
    }
    const pool = createPool({
      connectionString: DATABASE_URL,
      max: 3,
      applicationName: 'advisor-worker-billing',
    });
    const queue = new Queue(EMAIL_QUEUE, queueOptions(REDIS_URL, QUEUE_PREFIX));
    queue.on('error', (err) =>
      this.logger.error({ err: { message: err.message } }, 'fila de e-mail indisponível'),
    );
    this.pool = pool;
    this.queue = queue;
    const { logger } = this;
    const clock = systemClock;
    // Sem provedor: o worker só aplica o que já foi gravado; quem fala com o gateway é a API.
    const billing = new BillingService({
      pool,
      clock,
      logger,
      appUrl: APP_URL,
      onChanged: recalculateEntitlements,
    });
    const notices = new BillingNoticeDispatcher({
      pool,
      clock,
      logger,
      appUrl: APP_URL,
      enqueue: (job, jobId) => enqueueEmail(queue, job, { jobId }),
    });
    this.round = {
      events: () => processDueEvents({ pool, clock, logger, billing }),
      dueOrganizations: () => billing.dueOrganizations(),
      advance: (orgId) => billing.advance(orgId),
      notices: () => notices.runOnce(),
    };
    this.timer = setInterval(() => void this.runOnce(), BILLING_INTERVAL_MS);
    this.timer.unref();
    logger.info({ intervalMs: BILLING_INTERVAL_MS }, 'cobrança iniciada');
  }

  runOnce(): Promise<void> {
    if (!this.round) return Promise.resolve();
    this.running ??= runBillingRound(this.round, this.logger).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.queue?.close();
    await this.pool?.end();
  }
}
