import type { Logger } from '@advisor/core';
import { MetricsRegistry, QueueMetrics } from '@advisor/monitoring';
import { FileEmailSender, SmtpEmailSender, type EmailSender } from '@advisor/notifications';
import { Module, type DynamicModule } from '@nestjs/common';
import type { WorkerConfig } from './config';
import { AlertsScheduler } from './processors/alerts.scheduler';
import { BillingScheduler } from './processors/billing.scheduler';
import { DiagnosticsWorker } from './processors/diagnostics.worker';
import { EmailWorker } from './processors/email.worker';
import { MonthlySummaryScheduler } from './processors/monthly-summary.scheduler';
import { OrganizationPurgeScheduler } from './processors/purge.scheduler';
import { MetricsLifecycle, type MetricsPusherLike } from './metrics.lifecycle';
import { EMAIL_SENDER, LOGGER, METRICS_PUSHER, QUEUE_METRICS, WORKER_CONFIG } from './tokens';

export interface WorkerModuleOptions {
  config: WorkerConfig;
  logger: Logger;
  /** Substitui o adapter de e-mail (testes). Padrão: SMTP se SMTP_HOST existir; senão, arquivo. */
  emailSender?: EmailSender;
  /** Métricas das filas (E01-24). Padrão: registro próprio, sem envio (testes). */
  queueMetrics?: QueueMetrics;
  /** Envio periódico ao VictoriaMetrics; ausente quando METRICS_PUSH_URL não está definido. */
  metricsPusher?: MetricsPusherLike;
}

@Module({})
export class WorkerModule {
  static register(opts: WorkerModuleOptions): DynamicModule {
    const emailSender =
      opts.emailSender ??
      (opts.config.SMTP_HOST
        ? new SmtpEmailSender({
            host: opts.config.SMTP_HOST,
            port: opts.config.SMTP_PORT,
            secure: opts.config.SMTP_PORT === 465,
            user: opts.config.SMTP_USER,
            password: opts.config.SMTP_PASSWORD,
            from: opts.config.EMAIL_FROM!,
          })
        : new FileEmailSender({
            outboxDir: opts.config.EMAIL_OUTBOX_DIR,
            logger: opts.logger.child({ component: 'email' }),
          }));
    return {
      module: WorkerModule,
      providers: [
        { provide: WORKER_CONFIG, useValue: opts.config },
        { provide: LOGGER, useValue: opts.logger },
        { provide: EMAIL_SENDER, useValue: emailSender },
        {
          provide: QUEUE_METRICS,
          useValue: opts.queueMetrics ?? new QueueMetrics(new MetricsRegistry()),
        },
        { provide: METRICS_PUSHER, useValue: opts.metricsPusher ?? null },
        MetricsLifecycle,
        EmailWorker,
        OrganizationPurgeScheduler,
        DiagnosticsWorker,
        AlertsScheduler,
        BillingScheduler,
        MonthlySummaryScheduler,
      ],
    };
  }
}
