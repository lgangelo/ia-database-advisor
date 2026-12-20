import { hostname } from 'node:os';
import { createLogger, systemClock } from '@advisor/core';
import { createPool } from '@advisor/database';
import {
  HttpMetrics,
  MetricsPusher,
  MetricsRegistry,
  registerProcessMetrics,
} from '@advisor/monitoring';
import { EMAIL_QUEUE, queueOptions } from '@advisor/notifications';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createApp } from './app';
import { loadApiConfig } from './config';
import { RedisRateLimitStore } from './http/rate-limit';
import { QueueEmailOutbox } from './queue-email-outbox';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  const logger = createLogger({ name: 'api', level: config.LOG_LEVEL });
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    applicationName: 'advisor-api',
  });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });

  const emailQueue = new Queue(EMAIL_QUEUE, queueOptions(config.REDIS_URL));

  // Métricas da própria plataforma (E01-24): enviadas ao VictoriaMetrics interno, sem endpoint.
  const registry = new MetricsRegistry();
  const httpMetrics = new HttpMetrics(registry);
  const processMetrics = registerProcessMetrics(registry);
  const pusher = config.METRICS_PUSH_URL
    ? new MetricsPusher({
        registry,
        url: config.METRICS_PUSH_URL,
        job: 'api',
        instance: hostname(),
        intervalMs: config.METRICS_PUSH_INTERVAL_MS,
        logger,
      })
    : undefined;

  const app = await createApp({
    config,
    logger,
    pool,
    redis,
    rateLimitStore: new RedisRateLimitStore(redis),
    clock: systemClock,
    emailOutbox: new QueueEmailOutbox(emailQueue),
    httpMetrics,
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'encerrando');
    await app.close();
    await pusher?.stop();
    processMetrics.stop();
    await Promise.allSettled([emailQueue.close(), pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen(config.PORT, '0.0.0.0');
  logger.info({ port: config.PORT }, 'api pronta');
  if (pusher) pusher.start();
  else logger.warn('METRICS_PUSH_URL ausente: envio de métricas desligado');
}

bootstrap().catch((err: unknown) => {
  process.stderr.write(
    `Falha ao iniciar a API: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
