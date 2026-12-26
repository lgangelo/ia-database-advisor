import { z } from 'zod';

/** Fila de e-mails transacionais. O payload nunca carrega segredos além do link já assinado. */
export const EMAIL_QUEUE = 'notifications.email';

export const emailTemplateSchema = z.enum([
  'email_verification',
  'organization_invitation',
  'password_reset',
  /** Avisos da assinatura (fim do teste, atraso, suspensão...). O texto sai de `data.kind`. */
  'billing_notice',
  /** Resumo do mês pronto (T-170): só o link, sem número nem nome de banco. */
  'monthly_summary',
]);
export type EmailTemplate = z.infer<typeof emailTemplateSchema>;

export const emailJobSchema = z.object({
  template: emailTemplateSchema,
  to: z.string().email(),
  locale: z.enum(['pt-BR']).default('pt-BR'),
  /** Dados do template (ex.: nome, link). */
  data: z.record(z.string(), z.string()),
  orgId: z.string().uuid().optional(),
});
export type EmailJob = z.infer<typeof emailJobSchema>;
