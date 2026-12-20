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
} as const;
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];
