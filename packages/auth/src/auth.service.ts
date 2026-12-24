import { recordAudit } from '@advisor/audit';
import {
  ErrorCodes,
  type ForgotPasswordRequest,
  type LoginRequest,
  type MeResponse,
  type RegisterRequest,
  type ResendVerificationRequest,
  type ResetPasswordRequest,
  type User,
  type ListSessionsResponse,
  type RevokeOtherSessionsResponse,
} from '@advisor/contracts';
import { AppError, type Clock, type Logger, ipRateLimitKey, isUuid, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import {
  burnPasswordCheck,
  generateToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from './crypto';
import { AccessTokenService } from './jwt';
import { AuthPolicy, type AuthPolicyValues, pairLockoutSec } from './policy';
import type { EmailOutbox, RequestMeta } from './ports';

export interface AuthServiceDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  outbox: EmailOutbox;
  jwtSecret: string;
  /** URL pública do app, para montar links (ex.: verificação de e-mail). */
  appUrl: string;
  policy?: AuthPolicyValues;
}

export interface IssuedSession {
  user: User;
  sessionId: string;
  accessToken: string;
  accessExpiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  status: string;
  failed_login_count: number;
  locked_until: Date | null;
  email_verified_at: Date | null;
}

const invalidCredentials = () =>
  new AppError(
    'unauthenticated',
    ErrorCodes.AUTH_INVALID_CREDENTIALS,
    'E-mail ou senha inválidos.',
  );
const unauthenticated = () =>
  new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Sessão inválida ou expirada.');

const sessionNotFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Sessão não encontrada.');

function toUser(row: Pick<UserRow, 'id' | 'email' | 'name' | 'email_verified_at'>): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    emailVerified: row.email_verified_at !== null,
  };
}

/** Casos de uso de identidade. Não conhece HTTP: cookies e CSRF ficam na camada da API. */
export class AuthService {
  private readonly tokens: AccessTokenService;
  private readonly policy: AuthPolicyValues;

  constructor(private readonly deps: AuthServiceDeps) {
    this.policy = deps.policy ?? AuthPolicy;
    this.tokens = new AccessTokenService(deps.jwtSecret, deps.clock, this.policy.accessTokenTtlSec);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  private addSec(sec: number): Date {
    return new Date(this.now().getTime() + sec * 1000);
  }

  /**
   * Cadastro. A resposta é a mesma se o e-mail já existir (não revela contas existentes).
   * O hash da senha é calculado antes de consultar o banco para igualar o tempo dos dois caminhos.
   */
  async register(input: RegisterRequest, meta: RequestMeta = {}): Promise<void> {
    const passwordHash = await hashPassword(input.password);
    const created = await withTenant(this.deps.pool, {}, async ({ client }) => {
      const userId = newId();
      const res = await client.query(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [userId, input.email, input.name, passwordHash, this.now()],
      );
      if (res.rowCount === 0) return null;
      const token = generateToken();
      await client.query(
        `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          newId(),
          userId,
          hashToken(token),
          this.addSec(this.policy.emailVerificationTtlSec),
          this.now(),
        ],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'user.registered',
        targetType: 'user',
        targetId: userId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return { token };
    });

    if (!created) {
      this.deps.logger.info(
        { requestId: meta.requestId },
        'cadastro com e-mail já existente (resposta neutra)',
      );
      return;
    }
    try {
      await this.deps.outbox.enqueue({
        template: 'email_verification',
        to: input.email,
        locale: 'pt-BR',
        data: {
          name: input.name,
          verificationUrl: `${this.deps.appUrl}/verificar-email#token=${encodeURIComponent(created.token)}`,
        },
      });
    } catch (err) {
      // O usuário já existe; ele pode pedir reenvio (resendVerification). Não falha o cadastro.
      this.deps.logger.error(
        { err, requestId: meta.requestId },
        'falha ao enfileirar e-mail de verificação',
      );
    }
  }

  /**
   * Reenvia o e-mail de verificação (link expirado ou e-mail perdido). Resposta sempre neutra;
   * só age para conta ativa ainda não verificada, no máximo uma vez por
   * `emailVerificationResendCooldownSec`, e invalida os links anteriores.
   */
  async resendVerification(
    input: ResendVerificationRequest,
    meta: RequestMeta = {},
  ): Promise<void> {
    const now = this.now();
    const issued = await withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{ id: string; name: string; email: string }>(
        `SELECT id, name, email FROM users
          WHERE email = $1 AND status = 'active' AND email_verified_at IS NULL FOR UPDATE`,
        [input.email],
      );
      const user = rows[0];
      if (!user) return null;
      const recent = await client.query(
        `SELECT 1 FROM email_verification_tokens
          WHERE user_id = $1 AND used_at IS NULL AND created_at > $2 LIMIT 1`,
        [user.id, new Date(now.getTime() - this.policy.emailVerificationResendCooldownSec * 1000)],
      );
      if (recent.rowCount) return null;
      await client.query(
        `UPDATE email_verification_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
        [user.id, now],
      );
      const token = generateToken();
      await client.query(
        `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [newId(), user.id, hashToken(token), this.addSec(this.policy.emailVerificationTtlSec), now],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: user.id,
        action: 'user.email_verification_resent',
        targetType: 'user',
        targetId: user.id,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return { user, token };
    });
    if (!issued) {
      this.deps.logger.info(
        { requestId: meta.requestId },
        'reenvio de verificação ignorado (conta inexistente, já verificada ou pedido recente)',
      );
      return;
    }
    try {
      await this.deps.outbox.enqueue({
        template: 'email_verification',
        to: issued.user.email,
        locale: 'pt-BR',
        data: {
          name: issued.user.name,
          verificationUrl: `${this.deps.appUrl}/verificar-email#token=${encodeURIComponent(issued.token)}`,
        },
      });
    } catch (err) {
      this.deps.logger.error(
        { err, requestId: meta.requestId },
        'falha ao enfileirar reenvio do e-mail de verificação',
      );
    }
  }

  async verifyEmail(token: string, meta: RequestMeta = {}): Promise<void> {
    await withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{ user_id: string }>(
        `UPDATE email_verification_tokens SET used_at = $2
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
          RETURNING user_id`,
        [hashToken(token), this.now()],
      );
      const userId = rows[0]?.user_id;
      if (!userId) {
        throw new AppError(
          'validation',
          ErrorCodes.AUTH_TOKEN_INVALID,
          'Link inválido ou expirado.',
        );
      }
      await client.query(
        `UPDATE users SET email_verified_at = COALESCE(email_verified_at, $2), updated_at = $2 WHERE id = $1`,
        [userId, this.now()],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'user.email_verified',
        targetType: 'user',
        targetId: userId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
    });
  }

  /**
   * Pede a redefinição de senha. A resposta é sempre a mesma (não revela se a conta existe).
   * No máximo um e-mail por conta a cada `passwordResetCooldownSec`; um pedido novo invalida
   * os links anteriores ainda abertos.
   */
  async requestPasswordReset(input: ForgotPasswordRequest, meta: RequestMeta = {}): Promise<void> {
    const now = this.now();
    const issued = await withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{ id: string; name: string; email: string }>(
        `SELECT id, name, email FROM users WHERE email = $1 AND status = 'active' FOR UPDATE`,
        [input.email],
      );
      const user = rows[0];
      if (!user) return null;
      const recent = await client.query(
        `SELECT 1 FROM password_reset_tokens
          WHERE user_id = $1 AND used_at IS NULL AND created_at > $2 LIMIT 1`,
        [user.id, new Date(now.getTime() - this.policy.passwordResetCooldownSec * 1000)],
      );
      if (recent.rowCount) return { user, token: null };
      await client.query(
        `UPDATE password_reset_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
        [user.id, now],
      );
      const token = generateToken();
      await client.query(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [newId(), user.id, hashToken(token), this.addSec(this.policy.passwordResetTtlSec), now],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: user.id,
        action: 'auth.password_reset_requested',
        targetType: 'user',
        targetId: user.id,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return { user, token };
    });

    if (!issued) {
      this.deps.logger.info(
        { requestId: meta.requestId },
        'redefinição para e-mail desconhecido (resposta neutra)',
      );
      return;
    }
    if (!issued.token) {
      this.deps.logger.info(
        { requestId: meta.requestId },
        'redefinição ignorada: pedido recente para a mesma conta',
      );
      return;
    }
    try {
      await this.deps.outbox.enqueue({
        template: 'password_reset',
        to: issued.user.email,
        locale: 'pt-BR',
        data: {
          name: issued.user.name,
          resetUrl: `${this.deps.appUrl}/redefinir-senha#token=${encodeURIComponent(issued.token)}`,
        },
      });
    } catch (err) {
      this.deps.logger.error(
        { err, requestId: meta.requestId },
        'falha ao enfileirar e-mail de redefinição',
      );
    }
  }

  /**
   * Define a nova senha a partir do link. Token de uso único e com validade curta.
   * Efeitos: desbloqueia a conta, confirma o e-mail (quem abriu o link controla a caixa postal)
   * e encerra TODAS as sessões abertas, inclusive a de quem eventualmente roubou a senha antiga.
   */
  async resetPassword(input: ResetPasswordRequest, meta: RequestMeta = {}): Promise<void> {
    const now = this.now();
    await withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{ user_id: string }>(
        `UPDATE password_reset_tokens SET used_at = $2
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
          RETURNING user_id`,
        [hashToken(input.token), now],
      );
      const userId = rows[0]?.user_id;
      if (!userId) {
        throw new AppError(
          'validation',
          ErrorCodes.AUTH_TOKEN_INVALID,
          'Link inválido ou expirado.',
        );
      }
      const passwordHash = await hashPassword(input.password);
      const updated = await client.query(
        `UPDATE users
            SET password_hash = $2, failed_login_count = 0, locked_until = NULL,
                failed_window_started_at = NULL,
                email_verified_at = COALESCE(email_verified_at, $3), updated_at = $3
          WHERE id = $1 AND status = 'active'`,
        [userId, passwordHash, now],
      );
      if (!updated.rowCount) {
        throw new AppError(
          'validation',
          ErrorCodes.AUTH_TOKEN_INVALID,
          'Link inválido ou expirado.',
        );
      }
      await client.query(
        `UPDATE password_reset_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
        [userId, now],
      );
      // Quem controla a caixa postal recupera o acesso de qualquer IP: zera os bloqueios.
      await client.query(
        `UPDATE login_failures SET failed_count = 0, locked_until = NULL WHERE user_id = $1`,
        [userId],
      );
      const revoked = await client.query(
        `UPDATE sessions SET revoked_at = $2, revoked_reason = 'password_reset'
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId, now],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'auth.password_reset',
        targetType: 'user',
        targetId: userId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { sessionsRevoked: revoked.rowCount ?? 0 },
      });
    });
  }

  async login(input: LoginRequest, meta: RequestMeta = {}): Promise<IssuedSession> {
    const { rows } = await this.deps.pool.query<UserRow>(
      `SELECT id, email, name, password_hash, status, failed_login_count, locked_until, email_verified_at
         FROM users WHERE email = $1`,
      [input.email],
    );
    const user = rows[0];
    const now = this.now();
    // IPv6 conta pelo /64; sem IP conhecido, todas as tentativas caem na mesma chave.
    const ipKey = meta.ip ? ipRateLimitKey(meta.ip) : '';

    const fail = async (reason: string, userId: string | null) => {
      await withTenant(this.deps.pool, {}, ({ client }) =>
        recordAudit(client, {
          actorType: 'user',
          actorId: userId,
          action: 'auth.login_failed',
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { reason },
        }),
      );
      return invalidCredentials();
    };

    if (!user) {
      await burnPasswordCheck(input.password);
      throw await fail('unknown_email', null);
    }
    if (user.status !== 'active') {
      await burnPasswordCheck(input.password);
      throw await fail('account_inactive', user.id);
    }
    // Bloqueios: o do par (conta, IP) e o teto global da conta, que não vale para IPs que já
    // entraram nessa conta. Mesma resposta genérica em todos os casos.
    const { rows: state } = await this.deps.pool.query<{
      pair_locked_until: Date | null;
      known: boolean;
    }>(
      `SELECT (SELECT locked_until FROM login_failures WHERE user_id = $1 AND ip_key = $2)
                AS pair_locked_until,
              EXISTS (SELECT 1 FROM login_known_ips WHERE user_id = $1 AND ip_key = $2) AS known`,
      [user.id, ipKey],
    );
    const pairLockedUntil = state[0]?.pair_locked_until ?? null;
    const knownIp = state[0]?.known === true;
    if (pairLockedUntil && pairLockedUntil > now) {
      await burnPasswordCheck(input.password);
      throw await fail('ip_locked', user.id);
    }
    if (!knownIp && user.locked_until && user.locked_until > now) {
      await burnPasswordCheck(input.password);
      throw await fail('account_locked', user.id);
    }
    if (!(await verifyPassword(user.password_hash, input.password))) {
      throw await fail(await this.recordLoginFailure(user, ipKey, now, meta), user.id);
    }

    return withTenant(this.deps.pool, {}, async ({ client }) => {
      // O teto global não é zerado aqui: um ataque em andamento continua contido para IPs novos.
      await client.query(`UPDATE users SET last_login_at = $2, updated_at = $2 WHERE id = $1`, [
        user.id,
        now,
      ]);
      await client.query(
        `UPDATE login_failures SET failed_count = 0, locked_until = NULL
          WHERE user_id = $1 AND ip_key = $2`,
        [user.id, ipKey],
      );
      await client.query(
        `INSERT INTO login_known_ips (user_id, ip_key, last_success_at) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, ip_key) DO UPDATE SET last_success_at = EXCLUDED.last_success_at`,
        [user.id, ipKey, now],
      );
      const session = await this.createSession(client, toUser(user), newId(), meta);
      await recordAudit(client, {
        actorType: 'user',
        actorId: user.id,
        action: 'auth.login',
        targetType: 'session',
        targetId: session.sessionId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return session;
    });
  }

  /**
   * Troca o refresh token por um novo (rotação). Reuso de um token já rotacionado indica roubo:
   * a família inteira de sessões é revogada.
   */
  async refresh(refreshToken: string, meta: RequestMeta = {}): Promise<IssuedSession> {
    const outcome = await withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{
        id: string;
        user_id: string;
        family_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        revoked_reason: string | null;
      }>(
        `SELECT id, user_id, family_id, expires_at, revoked_at, revoked_reason
           FROM sessions WHERE refresh_token_hash = $1 FOR UPDATE`,
        [hashToken(refreshToken)],
      );
      const s = rows[0];
      if (!s) return { error: unauthenticated() };

      if (s.revoked_at) {
        const graceUntil = s.revoked_at.getTime() + this.policy.refreshReuseGraceSec * 1000;
        if (s.revoked_reason === 'rotated' && this.now().getTime() <= graceUntil) {
          // Duas abas renovaram ao mesmo tempo: a primeira já trocou os cookies do navegador.
          return {
            error: new AppError(
              'conflict',
              ErrorCodes.AUTH_REFRESH_CONCURRENT,
              'A sessão acabou de ser renovada em outra aba.',
            ),
          };
        }
        if (s.revoked_reason === 'rotated') {
          await client.query(
            `UPDATE sessions SET revoked_at = $2, revoked_reason = 'reuse_detected'
              WHERE family_id = $1 AND revoked_at IS NULL`,
            [s.family_id, this.now()],
          );
          await recordAudit(client, {
            actorType: 'user',
            actorId: s.user_id,
            action: 'auth.refresh_reuse_detected',
            targetType: 'session',
            targetId: s.id,
            requestId: meta.requestId ?? null,
            ip: meta.ip ?? null,
          });
        }
        // Retorna o erro em vez de lançar: a revogação da família precisa ser confirmada (COMMIT).
        return {
          error: new AppError(
            'unauthenticated',
            ErrorCodes.AUTH_SESSION_REVOKED,
            'Sessão encerrada.',
          ),
        };
      }
      if (s.expires_at <= this.now()) return { error: unauthenticated() };

      const { rows: users } = await client.query<UserRow>(
        `SELECT id, email, name, status, email_verified_at FROM users WHERE id = $1`,
        [s.user_id],
      );
      const user = users[0];
      if (!user || user.status !== 'active') return { error: unauthenticated() };

      await client.query(
        `UPDATE sessions SET revoked_at = $2, revoked_reason = 'rotated', last_used_at = $2 WHERE id = $1`,
        [s.id, this.now()],
      );
      return { session: await this.createSession(client, toUser(user), s.family_id, meta) };
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.session;
  }

  async logout(sessionId: string, userId: string, meta: RequestMeta = {}): Promise<void> {
    await withTenant(this.deps.pool, {}, async ({ client }) => {
      await client.query(
        `UPDATE sessions SET revoked_at = $3, revoked_reason = 'logout'
          WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [sessionId, userId, this.now()],
      );
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'auth.logout',
        targetType: 'session',
        targetId: sessionId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
    });
  }

  /** Sessões ativas do usuário, uma por família de rotação; a atual vem marcada. */
  async listSessions(userId: string, currentSessionId: string): Promise<ListSessionsResponse> {
    const { rows } = await this.deps.pool.query<{
      id: string;
      family_id: string;
      user_agent: string | null;
      ip: string | null;
      started_at: Date;
      last_seen_at: Date;
      expires_at: Date;
    }>(
      `SELECT s.id, s.family_id, s.user_agent, host(s.ip) AS ip,
              coalesce(s.last_used_at, s.created_at) AS last_seen_at, s.expires_at,
              (SELECT min(f.created_at) FROM sessions f WHERE f.family_id = s.family_id) AS started_at
         FROM sessions s
        WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > $2
        ORDER BY s.id = $3 DESC, last_seen_at DESC`,
      [userId, this.now(), currentSessionId],
    );
    return {
      items: rows.map((r) => ({
        id: r.family_id,
        current: r.id === currentSessionId,
        userAgent: r.user_agent,
        ip: r.ip,
        createdAt: r.started_at.toISOString(),
        lastSeenAt: r.last_seen_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
      })),
    };
  }

  /**
   * Encerra uma sessão (família) do próprio usuário. Retorna se era a sessão atual, para a API
   * apagar os cookies deste navegador. Família alheia ou já encerrada → NOT_FOUND.
   */
  async revokeSession(
    userId: string,
    familyId: string,
    currentSessionId: string,
    meta: RequestMeta = {},
  ): Promise<{ current: boolean }> {
    if (!isUuid(familyId)) throw sessionNotFound();
    return withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rows } = await client.query<{ id: string }>(
        `UPDATE sessions SET revoked_at = $3, revoked_reason = 'user_revoked'
          WHERE family_id = $1 AND user_id = $2 AND revoked_at IS NULL
          RETURNING id`,
        [familyId, userId, this.now()],
      );
      if (!rows.length) throw sessionNotFound();
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'auth.session_revoked',
        targetType: 'session',
        targetId: familyId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return { current: rows.some((r) => r.id === currentSessionId) };
    });
  }

  /** Encerra todas as sessões do usuário menos a atual ("sair dos outros aparelhos"). */
  async revokeOtherSessions(
    userId: string,
    currentSessionId: string,
    meta: RequestMeta = {},
  ): Promise<RevokeOtherSessionsResponse> {
    return withTenant(this.deps.pool, {}, async ({ client }) => {
      const { rowCount } = await client.query(
        `UPDATE sessions SET revoked_at = $3, revoked_reason = 'user_revoked_others'
          WHERE user_id = $1 AND revoked_at IS NULL
            AND family_id <> (SELECT family_id FROM sessions WHERE id = $2 AND user_id = $1)`,
        [userId, currentSessionId, this.now()],
      );
      const revoked = rowCount ?? 0;
      await recordAudit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'auth.sessions_revoked_others',
        targetType: 'user',
        targetId: userId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { revoked },
      });
      return { revoked };
    });
  }

  /** Valida o access token E confirma que a sessão não foi revogada (logout vale na hora). */
  async authenticate(accessToken: string): Promise<{ userId: string; sessionId: string }> {
    const claims = await this.tokens.verify(accessToken);
    const { rowCount } = await this.deps.pool.query(
      `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > $3
          AND u.status = 'active'`,
      [claims.sessionId, claims.userId, this.now()],
    );
    if (!rowCount) throw unauthenticated();
    return claims;
  }

  async me(userId: string): Promise<MeResponse> {
    const { rows } = await this.deps.pool.query<UserRow>(
      `SELECT id, email, name, email_verified_at FROM users WHERE id = $1`,
      [userId],
    );
    const user = rows[0];
    if (!user) throw unauthenticated();
    const memberships = await withTenant(this.deps.pool, { userId }, async ({ client }) => {
      const res = await client.query<{
        id: string;
        name: string;
        slug: string;
        status: string;
        role: string;
      }>(
        `SELECT o.id, o.name, o.slug, o.status, m.role
           FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active'
          ORDER BY o.name`,
        [userId],
      );
      return res.rows;
    });
    return {
      user: toUser(user),
      memberships: memberships.map((m) => ({
        organization: {
          id: m.id,
          name: m.name,
          slug: m.slug,
          status: m.status as MeResponse['memberships'][number]['organization']['status'],
        },
        role: m.role as MeResponse['memberships'][number]['role'],
      })),
    };
  }

  /**
   * Senha errada: conta a falha no par (conta, IP) e no teto global da conta, cada um numa única
   * instrução SQL (tentativas em paralelo contam todas). Devolve o motivo para a auditoria.
   */
  private async recordLoginFailure(
    user: Pick<UserRow, 'id'>,
    ipKey: string,
    now: Date,
    meta: RequestMeta,
  ): Promise<string> {
    const p = this.policy;
    const { rows: pair } = await this.deps.pool.query<{ failed_count: number }>(
      `INSERT INTO login_failures (user_id, ip_key, failed_count, last_failed_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (user_id, ip_key) DO UPDATE
         SET failed_count = CASE WHEN login_failures.last_failed_at <= $4 THEN 1
                                 ELSE login_failures.failed_count + 1 END,
             last_failed_at = EXCLUDED.last_failed_at
       RETURNING failed_count`,
      [user.id, ipKey, now, new Date(now.getTime() - p.pairFailureMemorySec * 1000)],
    );
    const pairCount = pair[0]?.failed_count ?? 1;
    const delaySec = pairLockoutSec(pairCount, p);
    if (delaySec > 0) {
      // GREATEST ignora NULL; nunca encurta um bloqueio já maior (corrida entre tentativas).
      await this.deps.pool.query(
        `UPDATE login_failures SET locked_until = GREATEST(locked_until, $3)
          WHERE user_id = $1 AND ip_key = $2`,
        [user.id, ipKey, new Date(now.getTime() + delaySec * 1000)],
      );
    }

    const windowStart = new Date(now.getTime() - p.accountFailureWindowSec * 1000);
    const { rows: acc } = await this.deps.pool.query<{ failed_login_count: number }>(
      `UPDATE users
          SET failed_login_count = CASE WHEN failed_window_started_at IS NULL
                                          OR failed_window_started_at <= $2 THEN 1
                                        ELSE failed_login_count + 1 END,
              failed_window_started_at = CASE WHEN failed_window_started_at IS NULL
                                                OR failed_window_started_at <= $2 THEN $3
                                              ELSE failed_window_started_at END,
              updated_at = $3
        WHERE id = $1
        RETURNING failed_login_count`,
      [user.id, windowStart, now],
    );
    const accountCount = acc[0]?.failed_login_count ?? 0;
    if (accountCount === p.accountMaxFailedLogins) {
      // Exatamente no teto (uma vez por janela): bloqueia IPs desconhecidos e alerta.
      await this.deps.pool.query(
        `UPDATE users SET locked_until = GREATEST(locked_until, $2) WHERE id = $1`,
        [user.id, new Date(now.getTime() + p.accountLockoutSec * 1000)],
      );
      this.deps.logger.warn(
        {
          alert: 'auth.login_account_ceiling',
          userId: user.id,
          failures: accountCount,
          windowSec: p.accountFailureWindowSec,
          requestId: meta.requestId,
        },
        'muitas senhas erradas para a mesma conta: IPs desconhecidos bloqueados',
      );
      return 'wrong_password_account_ceiling';
    }
    return delaySec > 0 ? 'wrong_password_ip_locked' : 'wrong_password';
  }

  private async createSession(
    client: pg.PoolClient,
    user: User,
    familyId: string,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const sessionId = newId();
    const refreshToken = generateToken();
    const refreshExpiresAt = this.addSec(this.policy.refreshTokenTtlSec);
    await client.query(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, family_id, user_agent, ip, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        sessionId,
        user.id,
        hashToken(refreshToken),
        familyId,
        meta.userAgent?.slice(0, 512) ?? null,
        meta.ip ?? null,
        refreshExpiresAt,
        this.now(),
      ],
    );
    return {
      user,
      sessionId,
      accessToken: await this.tokens.sign({ userId: user.id, sessionId }),
      accessExpiresAt: this.addSec(this.policy.accessTokenTtlSec),
      refreshToken,
      refreshExpiresAt,
    };
  }
}
