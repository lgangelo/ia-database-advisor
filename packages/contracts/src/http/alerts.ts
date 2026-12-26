import { z } from 'zod';
import { type FindingSeverity, findingSeveritySchema } from './findings';

/**
 * Avisos de problema (E14, D-23): `/api/v1/orgs/:orgId/alerts`. Um destino é um membro (e-mail) ou
 * uma conversa do Telegram, com a gravidade mínima que ele quer receber.
 */
export const alertChannelSchema = z.enum(['email', 'telegram']);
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
 * - `active`: recebe avisos. - `paused`: desligado por alguém.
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
  /** E-mail do membro, ou o nome da conversa do Telegram (null antes de conectar). */
  target: z.string().nullable(),
  minSeverity: findingSeveritySchema,
  notifyResolved: z.boolean(),
  enabled: z.boolean(),
  state: alertDestinationStateSchema,
  /** Código estável do último erro de envio (a tela traduz). */
  lastError: z.string().nullable(),
  lastSentAt: z.string().nullable(),
  /**
   * Só em e-mail e só quando o limite diário foi atingido: avisos que esperam o resumo e quando os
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
  channels: z.object({ email: z.boolean(), telegram: z.boolean() }),
  limit: z.number().int().nullable(),
});
export type ListAlertDestinationsResponse = z.infer<typeof listAlertDestinationsResponseSchema>;

const destinationName = z
  .string()
  .trim()
  .min(1, 'informe um nome')
  .max(80, 'no máximo 80 caracteres')
  .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), 'caractere inválido');

const preferences = {
  minSeverity: findingSeveritySchema.default('HIGH'),
  notifyResolved: z.boolean().default(true),
};

export const createAlertDestinationRequestSchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('email'), userId: z.uuid(), ...preferences }).strict(),
  z.object({ channel: z.literal('telegram'), name: destinationName, ...preferences }).strict(),
]);
export type CreateAlertDestinationRequest = z.infer<typeof createAlertDestinationRequestSchema>;

export const updateAlertDestinationRequestSchema = z
  .object({
    name: destinationName.optional(),
    minSeverity: findingSeveritySchema.optional(),
    notifyResolved: z.boolean().optional(),
    enabled: z.boolean().optional(),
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
