import { AppError } from '@advisor/core';
import { emailJobSchema } from '@advisor/contracts';
import { renderEmail, type EmailSender } from '@advisor/notifications';

/**
 * Processa um job de `notifications.email`: valida o payload (o Redis não é fonte confiável
 * de formato), renderiza o template e envia pela porta `EmailSender`.
 */
export async function processEmailJob(data: unknown, sender: EmailSender): Promise<void> {
  const parsed = emailJobSchema.safeParse(data);
  if (!parsed.success) {
    throw new AppError('validation', 'email_job_invalid', 'Job de e-mail inválido', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
    });
  }
  await sender.send(renderEmail(parsed.data));
}
