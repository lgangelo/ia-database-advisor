import { createLogger, systemClock } from '@advisor/core';
import { createPool } from '@advisor/database';
import { Redis } from 'ioredis';
import { createApp } from './app';
import { loadApiConfig } from './config';
import { RedisRateLimitStore } from './http/rate-limit';
import { TemporaryLogEmailOutbox } from './temporary-email-outbox';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  const logger = createLogger({ name: 'api', level: config.LOG_LEVEL });
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    applicationName: 'advisor-api',
  });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });

  const app = await createApp({
    config,
    logger,
    pool,
    redis,
    rateLimitStore: new RedisRateLimitStore(redis),
    clock: systemClock,
    emailOutbox: new TemporaryLogEmailOutbox(logger, config.NODE_ENV),
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'encerrando');
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen(config.PORT, '0.0.0.0');
  logger.info({ port: config.PORT }, 'api pronta');
}

bootstrap().catch((err: unknown) => {
  process.stderr.write(
    `Falha ao iniciar a API: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
