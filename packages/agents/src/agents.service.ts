import { createHash } from 'node:crypto';
import { recordAudit } from '@advisor/audit';
import {
  AGENT_CLOCK_SKEW_SECONDS,
  AGENT_LIMITS,
  AGENT_NONCE_PATTERN,
  AGENT_TIMESTAMP_PATTERN,
  type AgentConfigResponse,
  type AgentEnrollmentResponse,
  type AgentEnrollRequest,
  type AgentEnrollResponse,
  type AgentHeartbeatRequest,
  type AgentHeartbeatResponse,
  type AgentStatus,
  type AgentSummary,
  type CreateAgentRequest,
  ErrorCodes,
} from '@advisor/contracts';
import { AppError, type Clock, isUuid, type Logger, newId } from '@advisor/core';
import { switchTenantOrg, withTenant } from '@advisor/database';
import type { EntitlementService } from '@advisor/entitlements';
import {
  listInstancesOfAgent,
  queryTextConfigOfAgent,
  syncQueryTextConsents,
} from '@advisor/instances';
import type pg from 'pg';
import {
  type CredentialCipher,
  CredentialKeyUnavailableError,
  generateAgentSecret,
  generateEnrollmentToken,
  hashSecretToken,
  secretFingerprint,
  sha256Hex,
  signAgentRequest,
  signaturesMatch,
} from './crypto';
import { buildInstallCommands, type InstallerPlatforms, installerStatus } from './install-commands';
import { nonceKey, type NonceStore } from './nonce-store';

type Queryable = Pick<pg.PoolClient, 'query'>;

export interface AgentsSettings {
  /** Validade do token do comando de instalação (ONBOARDING §1.3: 15 min por padrão). */
  enrollmentTokenTtlSec: number;
  heartbeatIntervalSec: number;
  installBaseUrl: string;
  /** URL pública que o agente chama (mesma origem do app, T-23). */
  apiUrl: string;
  /** Sistemas com instalador publicado em `installBaseUrl` (release pode ser só Linux). */
  installerPlatforms: InstallerPlatforms;
}

export interface AgentsServiceDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  entitlements: EntitlementService;
  cipher: CredentialCipher;
  nonces: NonceStore;
  settings: AgentsSettings;
}

export interface AgentActor {
  orgId: string;
  userId: string;
}

export interface RequestMeta {
  requestId?: string;
  ip?: string;
}

/** Agente autenticado por assinatura: identidade derivada no servidor (I-05). */
export interface AuthenticatedAgent {
  agentId: string;
  orgId: string;
}

export interface SignedRequest {
  authorization: { agentId: string; signature: string } | null;
  method: string;
  target: string;
  timestamp: string | undefined;
  nonce: string | undefined;
  body: Buffer;
}

interface AgentRow {
  id: string;
  name: string;
  os: 'linux' | 'windows';
  hostname: string | null;
  arch: 'amd64' | 'arm64' | null;
  os_version: string | null;
  agent_version: string | null;
  enrolled_at: Date | null;
  last_heartbeat_at: Date | null;
  last_heartbeat: AgentHeartbeatRequest | null;
  revoked_at: Date | null;
  created_at: Date;
  pending_expires_at: Date | null;
}

const AGENT_COLUMNS = `a.id, a.name, a.os, a.hostname, a.arch, a.os_version, a.agent_version,
  a.enrolled_at, a.last_heartbeat_at, a.last_heartbeat, a.revoked_at, a.created_at,
  (SELECT t.expires_at FROM agent_enrollment_tokens t
    WHERE t.agent_id = a.id AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > $1
    ORDER BY t.created_at DESC LIMIT 1) AS pending_expires_at`;

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Agente não encontrado.');
const revoked = () => new AppError('unauthenticated', ErrorCodes.AGENT_REVOKED, 'Agente revogado.');
const unauthenticated = () =>
  new AppError(
    'unauthenticated',
    ErrorCodes.AGENT_UNAUTHENTICATED,
    'Assinatura do agente ausente ou inválida.',
  );
const enrollmentInvalid = () =>
  new AppError(
    'unauthenticated',
    ErrorCodes.AGENT_ENROLLMENT_INVALID,
    'Token de instalação inválido, expirado ou já usado. Gere um novo comando no app.',
  );

/** Status derivado das datas (nunca gravado à mão). Online = heartbeat em até 3 intervalos. */
export function agentStatus(
  row: Pick<AgentRow, 'revoked_at' | 'enrolled_at' | 'last_heartbeat_at'>,
  now: Date,
  heartbeatIntervalSec: number,
): AgentStatus {
  if (row.revoked_at) return 'revoked';
  if (!row.enrolled_at) return 'pending_install';
  const last = row.last_heartbeat_at ?? row.enrolled_at;
  return now.getTime() - last.getTime() <= 3 * heartbeatIntervalSec * 1000 ? 'online' : 'offline';
}

/**
 * Agentes (E09-02..05, E09-18). Lado do usuário: pré-cadastro, comando de instalação, revogação.
 * Lado do agente: enrollment, autenticação HMAC com anti-replay, heartbeat e config remota.
 *
 * O segredo do agente só existe em claro na resposta do enrollment e na memória durante a
 * verificação da assinatura: nunca em log, auditoria ou mensagem de erro.
 */
export class AgentsService {
  constructor(private readonly deps: AgentsServiceDeps) {}

  private now(): Date {
    return this.deps.clock.now();
  }

  private toSummary(r: AgentRow): AgentSummary {
    const hb = r.last_heartbeat;
    return {
      id: r.id,
      name: r.name,
      os: r.os,
      status: agentStatus(r, this.now(), this.deps.settings.heartbeatIntervalSec),
      hostname: r.hostname,
      arch: r.arch,
      osVersion: r.os_version,
      agentVersion: r.agent_version,
      enrolledAt: r.enrolled_at?.toISOString() ?? null,
      lastHeartbeatAt: r.last_heartbeat_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
      revokedAt: r.revoked_at?.toISOString() ?? null,
      pendingEnrollmentExpiresAt: r.revoked_at
        ? null
        : (r.pending_expires_at?.toISOString() ?? null),
      heartbeat: hb
        ? {
            uptimeSeconds: hb.uptimeSeconds,
            bufferBytes: hb.buffer.bytes,
            bufferOldestAt: hb.buffer.oldestAt,
            droppedBatches: hb.buffer.droppedBatches,
            collectors: hb.collectors,
          }
        : null,
    };
  }

  private async loadAgent(client: Queryable, agentId: string): Promise<AgentRow> {
    if (!isUuid(agentId)) throw notFound();
    const { rows } = await client.query<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.id = $2`,
      [this.now(), agentId],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  // -------------------------------------------------------------------------
  // Lado do usuário (/api/v1/orgs/:orgId/agents)
  // -------------------------------------------------------------------------

  async create(
    actor: AgentActor,
    input: CreateAgentRequest,
    meta: RequestMeta = {},
  ): Promise<AgentSummary> {
    await this.deps.entitlements.assertFeature(actor.orgId, 'agents.enroll');
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
      const { rows: used } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM agents WHERE organization_id = $1 AND revoked_at IS NULL',
        [actor.orgId],
      );
      await this.deps.entitlements.assertWithinLimit(
        actor.orgId,
        'agents.max',
        Number(used[0]!.n),
        1,
        client,
      );
      const id = newId();
      try {
        await client.query(
          `INSERT INTO agents (id, organization_id, name, os, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $6)`,
          [id, actor.orgId, input.name, input.os, actor.userId, this.now()],
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError(
            'conflict',
            ErrorCodes.AGENT_NAME_TAKEN,
            'Já existe um agente ativo com este nome.',
          );
        }
        throw err;
      }
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'agent.created',
        targetType: 'agent',
        targetId: id,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { name: input.name, os: input.os },
      });
      return this.toSummary(await this.loadAgent(client, id));
    });
  }

  async list(orgId: string): Promise<AgentSummary[]> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<AgentRow>(
        // organization_id explícito além do RLS (defesa em profundidade).
        `SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.organization_id = $2
          ORDER BY a.revoked_at IS NOT NULL, a.created_at DESC`,
        [this.now(), orgId],
      );
      return rows.map((r) => this.toSummary(r));
    });
  }

  async get(orgId: string, agentId: string): Promise<AgentSummary> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) =>
      this.toSummary(await this.loadAgent(client, agentId)),
    );
  }

  /** Para quem cadastra bancos: 404 se não for desta organização, 409 se revogado. */
  async assertActive(orgId: string, agentId: string): Promise<void> {
    const agent = await this.get(orgId, agentId);
    if (agent.status === 'revoked') {
      throw new AppError('conflict', ErrorCodes.AGENT_REVOKED, 'Agente revogado.');
    }
  }

  /**
   * Gera o comando de instalação com token de uso único. Revoga o token pendente anterior
   * ("Gerar novo comando revoga o anterior"). O token só aparece nesta resposta.
   */
  async issueEnrollment(
    actor: AgentActor,
    agentId: string,
    meta: RequestMeta = {},
  ): Promise<AgentEnrollmentResponse> {
    await this.deps.entitlements.assertFeature(actor.orgId, 'agents.enroll');
    const token = generateEnrollmentToken();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.deps.settings.enrollmentTokenTtlSec * 1000);
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const agent = await this.loadAgent(client, agentId);
      if (agent.revoked_at) {
        throw new AppError('conflict', ErrorCodes.AGENT_REVOKED, 'Agente revogado.');
      }
      const { rowCount } = await client.query(
        `UPDATE agent_enrollment_tokens SET revoked_at = $2
          WHERE agent_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [agentId, now],
      );
      await client.query(
        `INSERT INTO agent_enrollment_tokens
           (id, organization_id, agent_id, token_hash, expires_at, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [newId(), actor.orgId, agentId, hashSecretToken(token), expiresAt, actor.userId, now],
      );
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'agent.enrollment_issued',
        targetType: 'agent',
        targetId: agentId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { expiresAt: expiresAt.toISOString(), previousRevoked: rowCount ?? 0 },
      });
    });
    const { installBaseUrl, apiUrl, installerPlatforms } = this.deps.settings;
    return {
      agentId,
      enrollmentToken: token,
      expiresAt: expiresAt.toISOString(),
      installCommands: buildInstallCommands({ installBaseUrl, apiUrl, token }),
      installer: installerStatus(installerPlatforms),
    };
  }

  /** Revoga o agente: credencial e comando pendente deixam de valer na hora. */
  async revoke(actor: AgentActor, agentId: string, meta: RequestMeta = {}): Promise<AgentSummary> {
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const agent = await this.loadAgent(client, agentId);
      if (agent.revoked_at) return this.toSummary(agent);
      const now = this.now();
      await client.query(
        `UPDATE agents SET revoked_at = $2, revoked_by = $3, updated_at = $2 WHERE id = $1`,
        [agentId, now, actor.userId],
      );
      await client.query(
        `UPDATE agent_credentials SET revoked_at = $2 WHERE agent_id = $1 AND revoked_at IS NULL`,
        [agentId, now],
      );
      await client.query(
        `UPDATE agent_enrollment_tokens SET revoked_at = $2
          WHERE agent_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [agentId, now],
      );
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'agent.revoked',
        targetType: 'agent',
        targetId: agentId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { name: agent.name },
      });
      return this.toSummary(await this.loadAgent(client, agentId));
    });
  }

  // -------------------------------------------------------------------------
  // Lado do agente (/agent/v1)
  // -------------------------------------------------------------------------

  /**
   * Troca o token de uso único pela credencial individual. A organização vem do token, nunca do
   * agente. Token já usado → recusa e registra alerta de segurança na organização (ONBOARDING §1.3).
   */
  async enroll(req: AgentEnrollRequest, meta: RequestMeta = {}): Promise<AgentEnrollResponse> {
    const tokenHash = hashSecretToken(req.enrollmentToken);
    const now = this.now();
    type Outcome = { ok: AgentEnrollResponse } | { reused: true } | { invalid: true };
    const outcome = await withTenant<Outcome>(
      this.deps.pool,
      { enrollmentTokenHash: tokenHash },
      async ({ client }) => {
        const { rows } = await client.query<{
          id: string;
          organization_id: string;
          agent_id: string;
          expires_at: Date;
          used_at: Date | null;
          revoked_at: Date | null;
        }>(
          `SELECT id, organization_id, agent_id, expires_at, used_at, revoked_at
             FROM agent_enrollment_tokens WHERE token_hash = $1`,
          [tokenHash],
        );
        const token = rows[0];
        if (!token) return { invalid: true };
        await switchTenantOrg(client, token.organization_id);
        // Trava o token: dois instaladores com o mesmo comando não passam juntos.
        const { rows: locked } = await client.query<{ used_at: Date | null }>(
          'SELECT used_at FROM agent_enrollment_tokens WHERE id = $1 FOR UPDATE',
          [token.id],
        );
        const usedAt = locked[0]?.used_at;
        if (usedAt) {
          // Token vazado: quem o usou primeiro pode ter sido o invasor. A credencial emitida
          // naquele enroll (mesma transação, mesmo instante) deixa de valer; o dono gera um
          // comando novo para reinstalar. Credenciais de enrolls posteriores não são tocadas.
          const { rowCount } = await client.query(
            `UPDATE agent_credentials SET revoked_at = $3
              WHERE agent_id = $1 AND created_at = $2 AND revoked_at IS NULL`,
            [token.agent_id, usedAt, now],
          );
          await recordAudit(client, {
            organizationId: token.organization_id,
            actorType: 'system',
            action: 'agent.enrollment_reused',
            targetType: 'agent',
            targetId: token.agent_id,
            requestId: meta.requestId ?? null,
            ip: meta.ip ?? null,
            metadata: {
              hostname: req.agent.hostname,
              alert: 'security',
              credentialRevoked: (rowCount ?? 0) > 0,
            },
          });
          return { reused: true };
        }
        if (token.revoked_at || token.expires_at.getTime() <= now.getTime())
          return { invalid: true };
        const { rows: org } = await client.query<{ status: string }>(
          'SELECT status FROM organizations WHERE id = $1',
          [token.organization_id],
        );
        if (org[0]?.status !== 'active') return { invalid: true };
        const agent = await this.loadAgent(client, token.agent_id);
        if (agent.revoked_at) return { invalid: true };
        const enabled = await this.deps.entitlements.isEnabled(
          token.organization_id,
          'agents.enroll',
          client,
        );
        if (!enabled) return { invalid: true };

        await client.query('UPDATE agent_enrollment_tokens SET used_at = $2 WHERE id = $1', [
          token.id,
          now,
        ]);
        // Reinstalação: a credencial anterior deixa de valer.
        await client.query(
          `UPDATE agent_credentials SET revoked_at = $2 WHERE agent_id = $1 AND revoked_at IS NULL`,
          [agent.id, now],
        );
        const secret = generateAgentSecret();
        const { ciphertext, keyVersion } = this.deps.cipher.encrypt(secret, {
          organizationId: token.organization_id,
          agentId: agent.id,
        });
        const fingerprint = secretFingerprint(secret);
        await client.query(
          `INSERT INTO agent_credentials
             (id, organization_id, agent_id, secret_ciphertext, key_version, fingerprint, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [newId(), token.organization_id, agent.id, ciphertext, keyVersion, fingerprint, now],
        );
        await client.query(
          `UPDATE agents SET enrolled_at = $2, hostname = $3, os = $4, arch = $5, os_version = $6,
                  agent_version = $7, last_seen_ip = $8, updated_at = $2
            WHERE id = $1`,
          [
            agent.id,
            now,
            req.agent.hostname,
            req.agent.os,
            req.agent.arch,
            req.agent.osVersion ?? null,
            req.agent.version,
            meta.ip && isIp(meta.ip) ? meta.ip : null,
          ],
        );
        await recordAudit(client, {
          organizationId: token.organization_id,
          actorType: 'agent',
          actorId: agent.id,
          action: 'agent.enrolled',
          targetType: 'agent',
          targetId: agent.id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: {
            hostname: req.agent.hostname,
            os: req.agent.os,
            arch: req.agent.arch,
            version: req.agent.version,
            credentialFingerprint: fingerprint,
          },
        });
        return {
          ok: {
            schemaVersion: 1,
            agentId: agent.id,
            credential: { type: 'secret', secret },
            heartbeatIntervalSeconds: this.deps.settings.heartbeatIntervalSec,
          },
        };
      },
    );
    if ('ok' in outcome) return outcome.ok;
    this.deps.logger.warn(
      { requestId: meta.requestId, reused: 'reused' in outcome },
      'enrollment de agente recusado',
    );
    throw enrollmentInvalid();
  }

  /**
   * Verifica a assinatura ADV1-HMAC-SHA256 (T-31): formato, relógio (±300 s), credencial ativa,
   * HMAC em tempo constante, agente e organização ativos e, por último, nonce de uso único
   * (só depois da assinatura válida, para ninguém queimar nonces alheios).
   */
  async authenticate(req: SignedRequest): Promise<AuthenticatedAgent> {
    const auth = req.authorization;
    if (
      !auth ||
      !req.timestamp ||
      !AGENT_TIMESTAMP_PATTERN.test(req.timestamp) ||
      !req.nonce ||
      !AGENT_NONCE_PATTERN.test(req.nonce)
    ) {
      throw unauthenticated();
    }
    const skew = Math.abs(this.now().getTime() / 1000 - Number(req.timestamp));
    if (skew > AGENT_CLOCK_SKEW_SECONDS) {
      throw new AppError(
        'unauthenticated',
        ErrorCodes.AGENT_CLOCK_SKEW,
        'Relógio do servidor do agente fora da janela aceita (±5 min). Sincronize o horário (NTP).',
      );
    }
    const found = await withTenant(
      this.deps.pool,
      { agentId: auth.agentId },
      async ({ client }) => {
        const { rows } = await client.query<{
          organization_id: string;
          revoked_at: Date | null;
          secret_ciphertext: Buffer | null;
          key_version: number | null;
        }>(
          `SELECT a.organization_id, a.revoked_at, c.secret_ciphertext, c.key_version
           FROM agents a
           LEFT JOIN LATERAL (
             SELECT secret_ciphertext, key_version FROM agent_credentials
              WHERE agent_id = a.id ORDER BY revoked_at IS NULL DESC, created_at DESC LIMIT 1
           ) c ON true
          WHERE a.id = $1`,
          [auth.agentId],
        );
        const row = rows[0];
        if (!row) return null;
        await switchTenantOrg(client, row.organization_id);
        const { rows: org } = await client.query<{ status: string }>(
          'SELECT status FROM organizations WHERE id = $1',
          [row.organization_id],
        );
        return { ...row, orgActive: org[0]?.status === 'active' };
      },
    );
    if (!found?.secret_ciphertext || found.key_version === null) throw unauthenticated();

    let secret: string;
    try {
      secret = this.deps.cipher.decrypt(found.secret_ciphertext, found.key_version, {
        organizationId: found.organization_id,
        agentId: auth.agentId,
      });
    } catch (err) {
      // Chave ausente é erro de operação (500). Credencial que não decifra para ESTE agente e
      // organização (copiada de outra linha no banco, adulterada) não autentica.
      if (err instanceof CredentialKeyUnavailableError) throw err;
      this.deps.logger.warn(
        { agentId: auth.agentId },
        'credencial do agente não decifra para este agente e organização',
      );
      throw unauthenticated();
    }
    const expected = signAgentRequest(secret, {
      method: req.method,
      target: req.target,
      timestamp: req.timestamp,
      nonce: req.nonce,
      bodySha256Hex: sha256Hex(req.body),
    });
    if (!signaturesMatch(expected, auth.signature)) throw unauthenticated();
    // Assinatura válida de credencial já revogada (agente revogado ou reinstalado) ou de
    // organização encerrada: o agente deve parar.
    const { rows: active } = await withTenant(
      this.deps.pool,
      { orgId: found.organization_id },
      ({ client }) =>
        client.query<{ ok: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM agent_credentials WHERE agent_id = $1 AND revoked_at IS NULL) AS ok`,
          [auth.agentId],
        ),
    );
    if (found.revoked_at || !found.orgActive || !active[0]?.ok) throw revoked();

    const fresh = await this.deps.nonces.claim(
      nonceKey(found.organization_id, auth.agentId, req.nonce),
      2 * AGENT_CLOCK_SKEW_SECONDS,
    );
    if (!fresh) {
      throw new AppError(
        'unauthenticated',
        ErrorCodes.AGENT_REPLAY,
        'Requisição repetida (nonce já usado).',
      );
    }
    return { agentId: auth.agentId, orgId: found.organization_id };
  }

  async heartbeat(
    agent: AuthenticatedAgent,
    req: AgentHeartbeatRequest,
    meta: RequestMeta = {},
  ): Promise<AgentHeartbeatResponse> {
    const now = this.now();
    return withTenant(this.deps.pool, { orgId: agent.orgId }, async ({ client }) => {
      await client.query(
        `UPDATE agents SET last_heartbeat_at = $2, last_heartbeat = $3, hostname = $4,
                agent_version = $5, config_version = $6, last_seen_ip = $7, updated_at = $2
          WHERE id = $1`,
        [
          agent.agentId,
          now,
          JSON.stringify(req),
          req.hostname,
          req.agentVersion,
          req.configVersion,
          meta.ip && isIp(meta.ip) ? meta.ip : null,
        ],
      );
      // D-25: o consentimento do texto das consultas vem do servidor do cliente; a config logo
      // abaixo já responde com o que foi reconhecido.
      await syncQueryTextConsents(client, agent, req.queryTextConsents, now);
      const config = await this.buildConfig(client, agent);
      return {
        schemaVersion: 1,
        serverTime: now.toISOString(),
        configVersion: config.configVersion,
        heartbeatIntervalSeconds: config.heartbeatIntervalSeconds,
      };
    });
  }

  async config(agent: AuthenticatedAgent): Promise<AgentConfigResponse> {
    return withTenant(this.deps.pool, { orgId: agent.orgId }, ({ client }) =>
      this.buildConfig(client, agent),
    );
  }

  /**
   * Config remota (E09-05): intervalos sempre entre o mínimo da política e o máximo do contrato.
   * `configVersion` = hash do conteúdo, então muda sozinho quando um banco ou um limite muda.
   */
  private async buildConfig(
    client: Queryable,
    agent: AuthenticatedAgent,
  ): Promise<AgentConfigResponse> {
    const policy = await this.deps.entitlements.policyFor(agent.orgId, client);
    const min = Math.max(
      AGENT_LIMITS.minCollectionIntervalSeconds,
      policy.limits['collection.min_interval_seconds'] ?? AGENT_LIMITS.minCollectionIntervalSeconds,
    );
    const max = AGENT_LIMITS.maxCollectionIntervalSeconds;
    const clamp = (v: number) => Math.min(max, Math.max(min, v));
    const instances = await listInstancesOfAgent(client, agent.agentId);
    const consents = await queryTextConfigOfAgent(client, agent.agentId);
    const body: Omit<AgentConfigResponse, 'configVersion'> = {
      schemaVersion: 1,
      agentId: agent.agentId,
      heartbeatIntervalSeconds: this.deps.settings.heartbeatIntervalSec,
      collection: { minIntervalSeconds: min, maxIntervalSeconds: max },
      telemetry: {
        maxBodyBytes: AGENT_LIMITS.maxBodyBytes,
        maxItemsPerBatch: AGENT_LIMITS.maxItemsPerBatch,
        maxSamplesPerBatch: Math.min(
          AGENT_LIMITS.maxSamplesPerBatch,
          policy.limits['telemetry.max_samples_per_batch'] ?? AGENT_LIMITS.maxSamplesPerBatch,
        ),
      },
      // T-123: esta versão da plataforma guarda e mostra quem causa o bloqueio.
      blockingSessions: { enabled: true },
      // Métricas do servidor (T-121): só com o recurso liberado; ausente = o agente não coleta.
      ...(policy.features['host_metrics.collect']
        ? { hostMetrics: { enabled: true, intervalSeconds: clamp(HOST_METRICS_INTERVAL_SEC) } }
        : {}),
      instances: instances.map((i) => ({
        instanceRef: i.id,
        name: i.name,
        engine: i.engine,
        collectionIntervalSeconds: clamp(
          i.collectionIntervalSeconds ?? DEFAULT_COLLECTION_INTERVAL_SEC,
        ),
        ...(consents.has(i.id) ? { queryText: consents.get(i.id)! } : {}),
      })),
    };
    const configVersion = createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex')
      .slice(0, 32);
    return { ...body, configVersion };
  }
}

/** Intervalo da coleta de métricas do servidor (T-121), antes do limite da política. */
export const HOST_METRICS_INTERVAL_SEC = 60;

/** Intervalo de coleta quando o banco não define um (antes do limite da política). */
export const DEFAULT_COLLECTION_INTERVAL_SEC = 60;

function isIp(value: string): boolean {
  return /^[0-9a-fA-F:.]{2,45}$/.test(value);
}
