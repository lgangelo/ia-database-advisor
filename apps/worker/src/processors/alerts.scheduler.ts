import type { Logger } from '@advisor/core';
import { createPool } from '@advisor/database';
import {
  AlertDispatcher,
  type EmailSender,
  TeamsWebhookClient,
  TelegramClient,
  TelegramLinker,
  webhookCipher,
} from '@advisor/notifications';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type pg from 'pg';
import type { WorkerConfig } from '../config';
import { EMAIL_SENDER, LOGGER, WORKER_CONFIG } from '../tokens';

/**
 * Alertas de problema (E14, T-127): a cada ALERTS_INTERVAL_MS transforma os eventos dos achados em
 * mensagens e envia. Com TELEGRAM_BOT_TOKEN, também lê o bot para conectar conversas.
 */
@Injectable()
export class AlertsScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private pool: pg.Pool | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private dispatcher: Pick<AlertDispatcher, 'runOnce'> | undefined;
  private linker: TelegramLinker | undefined;
  private readonly logger: Logger;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) logger: Logger,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
  ) {
    this.logger = logger.child({ component: 'alerts' });
  }

  onApplicationBootstrap(): void {
    const {
      DATABASE_URL,
      APP_URL,
      TELEGRAM_BOT_TOKEN,
      ALERT_WEBHOOK_KEY,
      SMTP_HOST,
      ALERTS_INTERVAL_MS,
    } = this.config;
    if (!DATABASE_URL || !APP_URL) {
      this.logger.warn('DATABASE_URL ou APP_URL ausente: alertas de problema desligados');
      return;
    }
    this.pool = createPool({
      connectionString: DATABASE_URL,
      max: 3,
      applicationName: 'advisor-worker-alerts',
    });
    const telegram = TELEGRAM_BOT_TOKEN ? new TelegramClient(TELEGRAM_BOT_TOKEN) : undefined;
    this.dispatcher = new AlertDispatcher({
      pool: this.pool,
      logger: this.logger,
      appUrl: APP_URL,
      // Sem SMTP o e-mail só iria para a pasta de desenvolvimento: não conta como alerta entregue.
      email: SMTP_HOST ? this.email : undefined,
      emailLimits: {
        perOrganization: this.config.ALERTS_EMAIL_DAILY_LIMIT_ORG,
        perRecipient: this.config.ALERTS_EMAIL_DAILY_LIMIT_RECIPIENT,
      },
      telegram,
      teams: ALERT_WEBHOOK_KEY
        ? { cipher: webhookCipher(ALERT_WEBHOOK_KEY), sender: new TeamsWebhookClient() }
        : undefined,
    });
    if (telegram) {
      this.linker = new TelegramLinker({ pool: this.pool, telegram, logger: this.logger });
      this.linker.start();
    }
    this.timer = setInterval(() => void this.runOnce(), ALERTS_INTERVAL_MS);
    this.timer.unref();
    this.logger.info(
      {
        email: Boolean(SMTP_HOST),
        telegram: Boolean(telegram),
        teams: Boolean(ALERT_WEBHOOK_KEY),
        intervalMs: ALERTS_INTERVAL_MS,
      },
      'alertas de problema iniciados',
    );
  }

  /** Uma rodada por vez; erro é registrado e a próxima rodada tenta de novo. */
  runOnce(): Promise<void> {
    if (!this.dispatcher) return Promise.resolve();
    this.running ??= this.dispatcher
      .runOnce()
      .then((r) => {
        if (r.planned || r.sent || r.failed || r.held) this.logger.info(r, 'alertas processados');
      })
      .catch((err: unknown) =>
        this.logger.error(
          { err: { message: err instanceof Error ? err.message : String(err) } },
          'falha na rodada de alertas',
        ),
      )
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.all([this.running, this.linker?.stop()]);
    await this.pool?.end();
  }
}
