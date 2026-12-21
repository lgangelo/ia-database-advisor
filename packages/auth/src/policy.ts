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
  /**
   * Bloqueio por par (conta, IP de origem; IPv6 pelo /64): a partir desta falha seguida vinda do
   * mesmo IP, aquele IP espera antes de tentar de novo. Outros IPs não são afetados, então quem só
   * sabe o e-mail da vítima não a tranca para fora.
   */
  maxFailedLogins: 5,
  /** Primeiro atraso do par; dobra a cada falha seguinte, até `pairLockoutMaxSec`. */
  pairLockoutBaseSec: 30,
  pairLockoutMaxSec: 15 * 60,
  /** Falhas de um par sem novas falhas por este tempo são esquecidas. */
  pairFailureMemorySec: 24 * 60 * 60,
  /**
   * Teto global por conta (qualquer IP): ao atingir, gera alerta no log e bloqueia por
   * `accountLockoutSec` só os IPs que nunca tiveram login bem-sucedido nessa conta.
   */
  accountMaxFailedLogins: 50,
  accountFailureWindowSec: 60 * 60,
  accountLockoutSec: 60 * 60,
} as const;

export type AuthPolicyValues = { readonly [K in keyof typeof AuthPolicy]: number };

/**
 * Atraso do par (conta, IP) depois de `failedCount` falhas seguidas: 0 abaixo do limite; depois
 * 30 s, 1 min, 2 min, 4 min, 8 min e então 15 min a cada nova falha.
 */
export function pairLockoutSec(
  failedCount: number,
  policy: Pick<
    AuthPolicyValues,
    'maxFailedLogins' | 'pairLockoutBaseSec' | 'pairLockoutMaxSec'
  > = AuthPolicy,
): number {
  if (failedCount < policy.maxFailedLogins) return 0;
  const doublings = Math.min(failedCount - policy.maxFailedLogins, 30);
  return Math.min(policy.pairLockoutBaseSec * 2 ** doublings, policy.pairLockoutMaxSec);
}
