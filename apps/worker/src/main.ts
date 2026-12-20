import { hostname } from 'node:os';
import { createLogger } from '@advisor/core';
import {
  MetricsPusher,
  MetricsRegistry,
  QueueMetrics,
  registerProcessMetrics,
} from '@advisor/monitoring';
import { createWorkerApp } from './app';
import { loadWorkerConfig } from './config';

async function bootstrap(): Promise<void> {
  const config = loadWorkerConfig();
  const logger = createLogger({ name: 'worker', level: config.LOG_LEVEL });
  // Métricas da própria plataforma (E01-24): enviadas ao VictoriaMetrics interno; o worker
  // continua sem HTTP e sem porta.
  const registry = new MetricsRegistry();
  const queueMetrics = new QueueMetrics(registry);
  registerProcessMetrics(registry);
  const metricsPusher = config.METRICS_PUSH_URL
    ? new MetricsPusher({
        registry,
        url: config.METRICS_PUSH_URL,
        job: 'worker',
        instance: hostname(),
        intervalMs: config.METRICS_PUSH_INTERVAL_MS,
        logger,
      })
    : undefined;
  if (!metricsPusher) logger.warn('METRICS_PUSH_URL ausente: envio de métricas desligado');
  const app = await createWorkerApp({
    config,
    logger,
    queueMetrics,
    ...(metricsPusher ? { metricsPusher } : {}),
  });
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
