import { AppError } from '@advisor/core';
import { createTransport, type Transporter } from 'nodemailer';
import type { EmailMessage, EmailSender } from './email-sender';

export interface SmtpEmailSenderOptions {
  host: string;
  port: number;
  /** true = TLS desde o início (porta 465); false = exige STARTTLS. Nunca envia sem criptografia. */
  secure: boolean;
  user?: string | undefined;
  password?: string | undefined;
  /** Remetente, ex.: `Advisor <avisos@exemplo.com>`. */
  from: string;
  /** Só para testes. */
  transport?: Pick<Transporter, 'sendMail'>;
}

/**
 * Entrega por SMTP (T-127): serve para qualquer provedor (P-08 continua uma escolha de
 * configuração). O erro que sai daqui não leva resposta do servidor, endereço nem credencial.
 */
export class SmtpEmailSender implements EmailSender {
  private readonly transport: Pick<Transporter, 'sendMail'>;

  constructor(private readonly opts: SmtpEmailSenderOptions) {
    this.transport =
      opts.transport ??
      createTransport({
        host: opts.host,
        port: opts.port,
        secure: opts.secure,
        requireTLS: !opts.secure,
        ...(opts.user ? { auth: { user: opts.user, pass: opts.password ?? '' } } : {}),
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
  }

  async send(message: EmailMessage): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.opts.from,
        // Objeto, e não texto: vírgula ou "<>" no valor não viram outro destinatário.
        to: { name: '', address: message.to },
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    } catch (err) {
      const e = err as { responseCode?: number; code?: string };
      const recipientRefused =
        e.code === 'EENVELOPE' && typeof e.responseCode === 'number' && e.responseCode >= 500;
      if (recipientRefused) {
        throw new AppError('validation', 'email_recipient_refused', 'Destinatário recusado');
      }
      throw new AppError('unavailable', 'email_send_failed', 'Falha ao enviar o e-mail', {
        smtpCode: e.responseCode ?? null,
        reason: e.code ?? null,
      });
    }
  }
}
