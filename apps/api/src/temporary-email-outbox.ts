import type { EmailOutbox } from '@advisor/auth';
import type { EmailJob } from '@advisor/contracts';
import type { Logger } from '@advisor/core';

/**
 * TEMPORÁRIO (S1-09): até a fila notifications.email (S1-10) ser integrada à API, o e-mail só é
 * registrado no log. Fora de produção o link vai no log para permitir testar a verificação;
 * em produção o link nunca é logado.
 */
export class TemporaryLogEmailOutbox implements EmailOutbox {
  constructor(
    private readonly logger: Logger,
    private readonly nodeEnv: string,
  ) {}

  async enqueue(job: EmailJob): Promise<void> {
    this.logger.warn(
      {
        template: job.template,
        to: job.to,
        ...(this.nodeEnv !== 'production' ? { devLink: job.data.link } : {}),
      },
      'e-mail NÃO enviado: fila de e-mail ainda não integrada (temporário)',
    );
  }
}
