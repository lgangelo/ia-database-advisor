import type { EmailJob } from '@advisor/contracts';

/** Saída de e-mails (implementada pela fila notifications.email). */
export interface EmailOutbox {
  enqueue(job: EmailJob): Promise<void>;
}

/** Metadados da requisição para auditoria e sessões. */
export interface RequestMeta {
  requestId?: string;
  ip?: string;
  userAgent?: string;
}
