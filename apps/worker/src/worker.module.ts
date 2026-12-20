import type { Logger } from '@advisor/core';
import { FileEmailSender, type EmailSender } from '@advisor/notifications';
import { Module, type DynamicModule } from '@nestjs/common';
import type { WorkerConfig } from './config';
import { EmailWorker } from './processors/email.worker';
import { OrganizationPurgeScheduler } from './processors/purge.scheduler';
import { EMAIL_SENDER, LOGGER, WORKER_CONFIG } from './tokens';

export interface WorkerModuleOptions {
  config: WorkerConfig;
  logger: Logger;
  /** Substitui o adapter de e-mail (testes). Padrão: FileEmailSender (P-08 pendente). */
  emailSender?: EmailSender;
}

@Module({})
export class WorkerModule {
  static register(opts: WorkerModuleOptions): DynamicModule {
    const emailSender =
      opts.emailSender ??
      new FileEmailSender({
        outboxDir: opts.config.EMAIL_OUTBOX_DIR,
        logger: opts.logger.child({ component: 'email' }),
      });
    return {
      module: WorkerModule,
      providers: [
        { provide: WORKER_CONFIG, useValue: opts.config },
        { provide: LOGGER, useValue: opts.logger },
        { provide: EMAIL_SENDER, useValue: emailSender },
        EmailWorker,
        OrganizationPurgeScheduler,
      ],
    };
  }
}
