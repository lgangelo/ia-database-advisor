/** Regras de sessão e bloqueio (valores iniciais; ajustáveis sem migração). */
export const AuthPolicy = {
  accessTokenTtlSec: 10 * 60,
  refreshTokenTtlSec: 30 * 24 * 60 * 60,
  /**
   * Janela em que reapresentar um refresh token recém-rotacionado é tratado como corrida entre
   * abas (não como roubo): a família não é revogada.
   */
  refreshReuseGraceSec: 30,
  emailVerificationTtlSec: 24 * 60 * 60,
  /** Intervalo mínimo entre e-mails de verificação para a mesma conta (reenvio). */
  emailVerificationResendCooldownSec: 60,
  /** Link de redefinição de senha: curto, porque dá acesso à conta. */
  passwordResetTtlSec: 60 * 60,
  /** Intervalo mínimo entre e-mails de redefinição para a mesma conta (evita bombardeio). */
  passwordResetCooldownSec: 60,
  maxFailedLogins: 5,
  lockoutSec: 15 * 60,
} as const;

/** Após uma senha errada: novo contador e, se atingiu o limite, até quando a conta fica bloqueada. */
export function nextLockoutState(
  failedCount: number,
  now: Date,
  policy: Pick<typeof AuthPolicy, 'maxFailedLogins' | 'lockoutSec'> = AuthPolicy,
): { failedCount: number; lockedUntil: Date | null } {
  const next = failedCount + 1;
  if (next >= policy.maxFailedLogins) {
    return { failedCount: 0, lockedUntil: new Date(now.getTime() + policy.lockoutSec * 1000) };
  }
  return { failedCount: next, lockedUntil: null };
}
