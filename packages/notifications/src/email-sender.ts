/** Mensagem de e-mail pronta para envio (já renderizada). */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Porta de envio de e-mail. O provedor real ainda não foi escolhido (DECISIONS P-08);
 * até lá só existe o adapter de desenvolvimento (`FileEmailSender`).
 */
export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}
