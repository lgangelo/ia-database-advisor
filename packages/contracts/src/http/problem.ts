import { z } from 'zod';

/** Corpo de erro padrão da API (RFC 9457 — application/problem+json). */
export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.string(),
  detail: z.string().optional(),
  requestId: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type Problem = z.infer<typeof problemSchema>;

/** Códigos de erro estáveis expostos pela API. Nunca reutilizar um código com outro significado. */
export const ErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL: 'INTERNAL',
  CSRF_INVALID: 'CSRF_INVALID',
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  AUTH_ACCOUNT_LOCKED: 'AUTH_ACCOUNT_LOCKED',
  AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
  AUTH_SESSION_REVOKED: 'AUTH_SESSION_REVOKED',
  AUTH_EMAIL_NOT_VERIFIED: 'AUTH_EMAIL_NOT_VERIFIED',
  AUTH_TOKEN_INVALID: 'AUTH_TOKEN_INVALID',
  ORG_FORBIDDEN: 'ORG_FORBIDDEN',
  ORG_SLUG_TAKEN: 'ORG_SLUG_TAKEN',
  ORG_LAST_OWNER: 'ORG_LAST_OWNER',
  ORG_ALREADY_MEMBER: 'ORG_ALREADY_MEMBER',
  /** O nome digitado para confirmar o encerramento não confere. */
  ORG_CLOSE_CONFIRMATION_MISMATCH: 'ORG_CLOSE_CONFIRMATION_MISMATCH',
  INVITATION_INVALID: 'INVITATION_INVALID',
  INVITATION_EMAIL_MISMATCH: 'INVITATION_EMAIL_MISMATCH',
  INVITATION_ALREADY_PENDING: 'INVITATION_ALREADY_PENDING',
  /** Outra aba acabou de renovar a mesma sessão; os cookies novos já estão no navegador. */
  AUTH_REFRESH_CONCURRENT: 'AUTH_REFRESH_CONCURRENT',
  /** Duas operações simultâneas colidiram no banco (deadlock/serialização); repetir resolve. */
  CONCURRENT_UPDATE: 'CONCURRENT_UPDATE',
  /** Mudança de status de achado não permitida (ex.: achado já resolvido). */
  FINDING_STATUS_INVALID: 'FINDING_STATUS_INVALID',
  /** Corpo maior que o permitido. */
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  /** Corpo em formato que a rota não aceita (a API só aceita JSON). */
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  /** Recurso desligado na política da organização (entitlements). */
  ENTITLEMENT_FEATURE_LOCKED: 'ENTITLEMENT_FEATURE_LOCKED',
  /** Limite da política da organização atingido (entitlements). */
  ENTITLEMENT_LIMIT_EXCEEDED: 'ENTITLEMENT_LIMIT_EXCEEDED',
  /** Assinatura suspensa ou encerrada: a organização só consulta o que já tem. */
  ENTITLEMENT_READ_ONLY: 'ENTITLEMENT_READ_ONLY',
  /** Contratação pelo app desligada (nenhum provedor de pagamento configurado). */
  BILLING_CHECKOUT_UNAVAILABLE: 'BILLING_CHECKOUT_UNAVAILABLE',
  /** A situação da assinatura não permite esta ação (ex.: cancelar o que já acabou). */
  BILLING_STATE_INVALID: 'BILLING_STATE_INVALID',
  /** Preço inexistente ou de uma versão de plano que não é mais vendida. */
  BILLING_PRICE_UNAVAILABLE: 'BILLING_PRICE_UNAVAILABLE',
  /** O provedor de pagamento não respondeu; repetir com a mesma chave é seguro. */
  BILLING_PROVIDER_UNAVAILABLE: 'BILLING_PROVIDER_UNAVAILABLE',
  /** Teste ligado, mas o catálogo não tem plano de teste publicado. */
  BILLING_TRIAL_UNAVAILABLE: 'BILLING_TRIAL_UNAVAILABLE',
  /** Chave de idempotência ausente, inválida ou já usada em outro pedido. */
  IDEMPOTENCY_KEY_INVALID: 'IDEMPOTENCY_KEY_INVALID',
  /** Assinatura do webhook ausente, inválida ou vencida. */
  WEBHOOK_SIGNATURE_INVALID: 'WEBHOOK_SIGNATURE_INVALID',
  /** Já existe agente ativo com este nome na organização. */
  AGENT_NAME_TAKEN: 'AGENT_NAME_TAKEN',
  /** Agente revogado: não aceita novo comando nem chamadas. */
  AGENT_REVOKED: 'AGENT_REVOKED',
  /** Token de enrollment inválido, expirado, revogado ou já usado. */
  AGENT_ENROLLMENT_INVALID: 'AGENT_ENROLLMENT_INVALID',
  /** Assinatura ausente ou inválida (o agente não deve insistir sem corrigir). */
  AGENT_UNAUTHENTICATED: 'AGENT_UNAUTHENTICATED',
  /** Relógio do agente fora da janela aceita (±300 s). */
  AGENT_CLOCK_SKEW: 'AGENT_CLOCK_SKEW',
  /** Nonce repetido dentro da janela: requisição reaproveitada. */
  AGENT_REPLAY: 'AGENT_REPLAY',
  /** Já existe banco com este nome na organização. */
  INSTANCE_NAME_TAKEN: 'INSTANCE_NAME_TAKEN',
  /** Engine só muda antes da primeira coleta válida (as séries já gravadas são da engine antiga). */
  INSTANCE_ENGINE_LOCKED: 'INSTANCE_ENGINE_LOCKED',
  /** Layout de painel em versão de formato que o servidor não aceita mais (ou ainda). */
  PANEL_LAYOUT_VERSION: 'PANEL_LAYOUT_VERSION',
  /** Outra aba ou pessoa salvou o painel depois da revisão que o cliente leu. */
  PANEL_REVISION_CONFLICT: 'PANEL_REVISION_CONFLICT',
  /** Widget fixado num banco que não existe (ou foi removido) nesta organização. */
  PANEL_INSTANCE_UNKNOWN: 'PANEL_INSTANCE_UNKNOWN',
  /** Esta pessoa ou conversa já recebe alertas desta organização. */
  ALERT_DESTINATION_EXISTS: 'ALERT_DESTINATION_EXISTS',
  /** O canal (e-mail, Telegram ou Teams) não está configurado nesta plataforma. */
  ALERT_CHANNEL_UNAVAILABLE: 'ALERT_CHANNEL_UNAVAILABLE',
  /** O destino ainda não pode receber (Telegram não conectado, pausado ou membro fora). */
  ALERT_DESTINATION_NOT_READY: 'ALERT_DESTINATION_NOT_READY',
  /** O limite diário de e-mails de alerta desta pessoa ou da organização foi atingido. */
  ALERT_DAILY_LIMIT_REACHED: 'ALERT_DAILY_LIMIT_REACHED',
  /** Janela de manutenção com horário que não vale (já terminou, fuso desconhecido). */
  MAINTENANCE_SCHEDULE_INVALID: 'MAINTENANCE_SCHEDULE_INVALID',
  /** Quantidade máxima de janelas de manutenção da organização (proteção técnica). */
  MAINTENANCE_LIMIT_REACHED: 'MAINTENANCE_LIMIT_REACHED',
  /** Lote fora do contrato ou do catálogo de métricas; reenviar igual não adianta. */
  TELEMETRY_INVALID: 'TELEMETRY_INVALID',
  /** O lote cita um banco que não pertence a este agente. */
  TELEMETRY_UNKNOWN_INSTANCE: 'TELEMETRY_UNKNOWN_INSTANCE',
  /** Armazenamento de métricas indisponível; reenviar depois (com o mesmo batchId). */
  TELEMETRY_STORAGE_UNAVAILABLE: 'TELEMETRY_STORAGE_UNAVAILABLE',
  /** Leitura de métricas indisponível (VictoriaMetrics fora ou não configurado); tentar depois. */
  METRICS_UNAVAILABLE: 'METRICS_UNAVAILABLE',
} as const;
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];
