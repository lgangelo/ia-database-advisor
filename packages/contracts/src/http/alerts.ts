import { z } from 'zod';
import { type FindingSeverity, findingSeveritySchema } from './findings';

/**
 * Alertas de problema (E14, D-23): `/api/v1/orgs/:orgId/alerts`. Um destino é um membro (e-mail),
 * uma conversa do Telegram ou um canal do Microsoft Teams, com a gravidade mínima que ele quer receber.
 */
export const alertChannelSchema = z.enum(['email', 'telegram', 'teams']);
export type AlertChannel = z.infer<typeof alertChannelSchema>;

/** Da mais leve para a mais grave. */
export const SEVERITY_RANK: Record<FindingSeverity, number> = {
  INFO: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

/**
 * - `active`: recebe alertas. - `paused`: desligado por alguém.
 * - `waiting_link`: Telegram ainda não conectado. - `link_expired`: o link de conexão venceu.
 * - `failing`: o último envio falhou (`lastError`). - `unavailable`: a pessoa saiu da organização
 *   ou não confirmou o e-mail.
 */
export const alertDestinationStateSchema = z.enum([
  'active',
  'paused',
  'waiting_link',
  'link_expired',
  'failing',
  'unavailable',
]);
export type AlertDestinationState = z.infer<typeof alertDestinationStateSchema>;

export const alertDestinationSchema = z.object({
  id: z.uuid(),
  channel: alertChannelSchema,
  name: z.string(),
  /**
   * E-mail do membro, ou o nome da conversa do Telegram (null antes de conectar). Sempre null no
   * Teams: o endereço do webhook é segredo e a API nunca o devolve.
   */
  target: z.string().nullable(),
  minSeverity: findingSeveritySchema,
  notifyResolved: z.boolean(),
  enabled: z.boolean(),
  state: alertDestinationStateSchema,
  /** Código estável do último erro de envio (a tela traduz). */
  lastError: z.string().nullable(),
  lastSentAt: z.string().nullable(),
  /**
   * Só em e-mail e só quando o limite diário foi atingido: alertas que esperam o resumo e quando os
   * envios voltam. Null = recebe normalmente.
   */
  dailyLimit: z
    .object({ waiting: z.number().int().nonnegative(), resumesAt: z.string() })
    .nullable(),
});
export type AlertDestination = z.infer<typeof alertDestinationSchema>;

export const listAlertDestinationsResponseSchema = z.object({
  items: z.array(alertDestinationSchema),
  /** O canal está configurado nesta plataforma? Sem isso a tela não oferece o que não funciona. */
  channels: z.object({ email: z.boolean(), telegram: z.boolean(), teams: z.boolean() }),
  limit: z.number().int().nullable(),
});
export type ListAlertDestinationsResponse = z.infer<typeof listAlertDestinationsResponseSchema>;

const destinationName = z
  .string()
  .trim()
  .min(1, 'informe um nome')
  .max(80, 'no máximo 80 caracteres')
  .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), 'caractere inválido');

/** Domínios oficiais do gatilho de webhook dos Fluxos de trabalho, na nuvem pública (P-67). */
const TEAMS_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(api\.powerplatform\.com|logic\.azure\.com)$/;

/**
 * Endereço de webhook do Teams normalizado, ou null se não for um. Só https, porta padrão, domínio
 * da Microsoft e com assinatura: é a mesma conferência no cadastro e a cada envio (T-161).
 */
export function teamsWebhookUrl(raw: string): string | null {
  const text = raw.trim();
  if (text.length > 2048 || /[\s\p{Cc}\\]/u.test(text) || !URL.canParse(text)) return null;
  const url = new URL(text);
  const ok =
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.hash === '' &&
    TEAMS_HOST.test(url.hostname) &&
    url.pathname.includes('/workflows/') &&
    Boolean(url.searchParams.get('sig'));
  return ok ? url.href : null;
}

const webhookUrl = z.string().transform((raw, ctx) => {
  const url = teamsWebhookUrl(raw);
  if (url) return url;
  ctx.addIssue({
    code: 'custom',
    message: 'cole o endereço completo que o Teams mostrou, começando com https://',
  });
  return z.NEVER;
});

const preferences = {
  minSeverity: findingSeveritySchema.default('HIGH'),
  notifyResolved: z.boolean().default(true),
};

export const createAlertDestinationRequestSchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('email'), userId: z.uuid(), ...preferences }).strict(),
  z.object({ channel: z.literal('telegram'), name: destinationName, ...preferences }).strict(),
  z
    .object({ channel: z.literal('teams'), name: destinationName, webhookUrl, ...preferences })
    .strict(),
]);
export type CreateAlertDestinationRequest = z.infer<typeof createAlertDestinationRequestSchema>;

export const updateAlertDestinationRequestSchema = z
  .object({
    name: destinationName.optional(),
    minSeverity: findingSeveritySchema.optional(),
    notifyResolved: z.boolean().optional(),
    enabled: z.boolean().optional(),
    /** Só no Teams: troca o endereço do canal. */
    webhookUrl: webhookUrl.optional(),
  })
  .strict();
export type UpdateAlertDestinationRequest = z.infer<typeof updateAlertDestinationRequestSchema>;

/** Links de uso único para ligar uma conversa. Só aparecem nesta resposta (o banco guarda o hash). */
export const telegramLinkSchema = z.object({
  privateUrl: z.url(),
  groupUrl: z.url(),
  expiresAt: z.string(),
});
export type TelegramLink = z.infer<typeof telegramLinkSchema>;

export const createAlertDestinationResponseSchema = z.object({
  destination: alertDestinationSchema,
  link: telegramLinkSchema.nullable(),
});
export type CreateAlertDestinationResponse = z.infer<typeof createAlertDestinationResponseSchema>;

/** 202: a mensagem de teste entrou na fila; o resultado aparece no estado do destino. */
export const alertTestResponseSchema = z.object({ queued: z.literal(true) });
