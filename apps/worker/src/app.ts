import 'reflect-metadata';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestPinoLogger } from './nest-logger';
import { WorkerModule, type WorkerModuleOptions } from './worker.module';

/** Cria o application context do NestJS (sem HTTP) e inicia os consumidores das filas. */
export async function createWorkerApp(opts: WorkerModuleOptions): Promise<INestApplicationContext> {
  const app = await NestFactory.createApplicationContext(WorkerModule.register(opts), {
    logger: new NestPinoLogger(opts.logger.child({ component: 'nest' })),
    abortOnError: false,
  });
  await app.init();
  return app;
}
