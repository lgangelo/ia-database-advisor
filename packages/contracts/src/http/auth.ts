import { z } from 'zod';
import { displayText, roleSchema } from './organizations';

const email = z.string().trim().toLowerCase().email().max(254);

/** Política de senha inicial: tamanho é o que mais importa (NIST SP 800-63B). */
export const passwordSchema = z.string().min(12, 'mínimo de 12 caracteres').max(256);

export const registerRequestSchema = z.object({
  email,
  password: passwordSchema,
  name: displayText(1, 120),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email,
  password: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const verifyEmailRequestSchema = z.object({ token: z.string().min(20).max(200) });
export type VerifyEmailRequest = z.infer<typeof verifyEmailRequestSchema>;

export const forgotPasswordRequestSchema = z.object({ email });
export type ForgotPasswordRequest = z.infer<typeof forgotPasswordRequestSchema>;

/** Reenvio do e-mail de verificação; a resposta é sempre a mesma. */
export const resendVerificationRequestSchema = z.object({ email });
export type ResendVerificationRequest = z.infer<typeof resendVerificationRequestSchema>;

export const resetPasswordRequestSchema = z.object({
  token: z.string().min(20).max(200),
  password: passwordSchema,
});
export type ResetPasswordRequest = z.infer<typeof resetPasswordRequestSchema>;

export const userSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  name: z.string(),
  emailVerified: z.boolean(),
});
export type User = z.infer<typeof userSchema>;

export const membershipSummarySchema = z.object({
  organization: z.object({
    id: z.string().uuid(),
    name: z.string(),
    slug: z.string(),
    /** UI-02. Hoje o /me só lista organizações ativas; as encerradas vêm de /closed-orgs. */
    status: z.enum(['active', 'suspended', 'closed']),
  }),
  role: roleSchema,
});

export const meResponseSchema = z.object({
  user: userSchema,
  memberships: z.array(membershipSummarySchema),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

/**
 * Sessão ativa do usuário (E01-22). O id é o da família de rotação: continua o mesmo enquanto o
 * refresh token é trocado, então serve para encerrar a sessão em outro aparelho.
 */
export const activeSessionSchema = z.object({
  id: z.string(),
  current: z.boolean(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.string(),
  /** Último login ou refresh neste aparelho. */
  lastSeenAt: z.string(),
  expiresAt: z.string(),
});
export type ActiveSession = z.infer<typeof activeSessionSchema>;

export const listSessionsResponseSchema = z.object({ items: z.array(activeSessionSchema) });
export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>;

export const revokeOtherSessionsResponseSchema = z.object({ revoked: z.number().int() });
export type RevokeOtherSessionsResponse = z.infer<typeof revokeOtherSessionsResponseSchema>;
