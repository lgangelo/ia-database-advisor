import { createLogger } from '@advisor/core';
import { createWorkerApp } from './app';
import { loadWorkerConfig } from './config';

async function bootstrap(): Promise<void> {
  const config = loadWorkerConfig();
  const logger = createLogger({ name: 'worker', level: config.LOG_LEVEL });
  const app = await createWorkerApp({ config, logger });
  // SIGTERM/SIGINT: o Nest chama os hooks de shutdown (o job em andamento termina antes).
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  logger.info({ nodeEnv: config.NODE_ENV }, 'worker iniciado');
}

bootstrap().catch((err: unknown) => {
  createLogger({ name: 'worker' }).fatal(
    { err: err instanceof Error ? { name: err.name, message: err.message } : String(err) },
    'falha ao iniciar o worker',
  );
  process.exitCode = 1;
});
