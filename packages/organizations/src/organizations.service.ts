import { randomBytes } from 'node:crypto';
import { recordAudit } from '@advisor/audit';
import { type EmailOutbox, generateToken, hashToken, type RequestMeta } from '@advisor/auth';
import {
  type AuditLogEntry,
  type ClosedOrganization,
  type CreateInvitationRequest,
  type CreateOrganizationRequest,
  ErrorCodes,
  type Invitation,
  type InvitationPreview,
  type Member,
  type Organization,
  type OrganizationWithRole,
  type Page,
  type PageQuery,
  type Role,
} from '@advisor/contracts';
import { AppError, type Clock, isUuid, type Logger, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import { can, canChangeRole, canRemoveMember, type Permission } from './permissions';
import { slugify, slugWithSuffix } from './slug';

export const INVITATION_TTL_SEC = 7 * 24 * 60 * 60;
/** Encerrada, a organização é apagada após este prazo (DECISIONS D-12). Até lá, o owner reabre. */
export const ORGANIZATION_PURGE_DELAY_SEC = 30 * 24 * 60 * 60;

/** Quem age sobre a organização: vem do TenantGuard (membership validada no servidor). */
export interface Actor {
  userId: string;
  orgId: string;
  role: Role;
}

export interface OrganizationsServiceDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  outbox: EmailOutbox;
  appUrl: string;
  /**
   * Ligação com a parte comercial, feita por quem monta a aplicação (este pacote não conhece o
   * billing). Rodam na mesma transação: se falharem, a organização não é criada nem encerrada.
   */
  hooks?: {
    created?: OrganizationHook;
    closing?: OrganizationHook;
  };
}

export type OrganizationHook = (
  client: pg.PoolClient,
  actor: { orgId: string; userId: string },
  meta: RequestMeta,
) => Promise<void>;

interface OrgRow {
  id: string;
  name: string;
  slug: string;
  status: Organization['status'];
  created_at: Date;
}

/** Não-membro recebe "não encontrado": a API não revela que a organização existe (ADR-0003). */
const notFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Organização não encontrada.');
const forbidden = () =>
  new AppError(
    'forbidden',
    ErrorCodes.ORG_FORBIDDEN,
    'Seu papel nesta organização não permite esta ação.',
  );
const lastOwner = () =>
  new AppError(
    'conflict',
    ErrorCodes.ORG_LAST_OWNER,
    'A organização precisa de pelo menos um owner.',
  );

function toOrganization(r: OrgRow): Organization {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    status: r.status,
    createdAt: r.created_at.toISOString(),
  };
}

function encodeCursor(id: string): string {
  return Buffer.from(id).toString('base64url');
}
function decodeCursor(cursor: string | undefined): string | null {
  if (!cursor) return null;
  const id = Buffer.from(cursor, 'base64url').toString();
  if (!isUuid(id))
    throw new AppError('validation', ErrorCodes.VALIDATION_FAILED, 'Cursor inválido.');
  return id;
}

function page<T extends { id: string }, R>(rows: T[], limit: number, map: (r: T) => R): Page<R> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items: items.map(map), nextCursor: hasMore ? encodeCursor(items.at(-1)!.id) : null };
}

/**
 * Casos de uso de organização, membros e convites. Toda consulta roda em `withTenant`,
 * então o RLS do PostgreSQL filtra de novo o que a aplicação já filtrou.
 */
export class OrganizationsService {
  constructor(private readonly deps: OrganizationsServiceDeps) {}

  private now(): Date {
    return this.deps.clock.now();
  }

  private assert(actor: Actor, permission: Permission): void {
    if (!can(actor.role, permission)) throw forbidden();
  }

  /** Papel do usuário na organização; 404 se não for membro ativo de organização ativa. */
  async resolveMembership(userId: string, orgId: string): Promise<Role> {
    if (!isUuid(orgId)) throw notFound();
    const role = await withTenant(this.deps.pool, { userId }, async ({ client }) => {
      const { rows } = await client.query<{ role: Role }>(
        `SELECT m.role FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active' AND o.status = 'active'`,
        [orgId, userId],
      );
      return rows[0]?.role;
    });
    if (!role) throw notFound();
    return role;
  }

  async create(
    userId: string,
    input: CreateOrganizationRequest,
    meta: RequestMeta = {},
  ): Promise<OrganizationWithRole> {
    const { rows: users } = await this.deps.pool.query<{ email_verified_at: Date | null }>(
      `SELECT email_verified_at FROM users WHERE id = $1 AND status = 'active'`,
      [userId],
    );
    if (!users[0])
      throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Não autenticado.');
    if (!users[0].email_verified_at) {
      throw new AppError(
        'forbidden',
        ErrorCodes.AUTH_EMAIL_NOT_VERIFIED,
        'Confirme seu e-mail antes de criar uma organização.',
      );
    }

    const orgId = newId();
    return withTenant(this.deps.pool, { orgId, userId }, async ({ client }) => {
      const base = input.slug ?? slugify(input.name);
      let org: OrgRow | undefined;
      // Slug informado pelo usuário: conflito é erro. Slug gerado: tenta sufixos curtos.
      const candidates = input.slug
        ? [base]
        : [
            base,
            ...Array.from({ length: 4 }, () =>
              slugWithSuffix(base, randomBytes(2).toString('hex')),
            ),
          ];
      for (const slug of candidates) {
        const { rows } = await client.query<OrgRow>(
          `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $5)
           ON CONFLICT (slug) DO NOTHING
           RETURNING id, name, slug, status, created_at`,
          [orgId, input.name, slug, userId, this.now()],
        );
        org = rows[0];
        if (org) break;
      }
      if (!org)
        throw new AppError('conflict', ErrorCodes.ORG_SLUG_TAKEN, 'Este endereço já está em uso.');

      await client.query(
        `INSERT INTO memberships (id, organization_id, user_id, role, created_at, updated_at)
         VALUES ($1, $2, $3, 'owner', $4, $4)`,
        [newId(), orgId, userId, this.now()],
      );
      await recordAudit(client, {
        organizationId: orgId,
        actorType: 'user',
        actorId: userId,
        action: 'organization.created',
        targetType: 'organization',
        targetId: orgId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { slug: org.slug },
      });
      await this.deps.hooks?.created?.(client, { orgId, userId }, meta);
      return { organization: toOrganization(org), role: 'owner' };
    });
  }

  async listForUser(userId: string): Promise<OrganizationWithRole[]> {
    return withTenant(this.deps.pool, { userId }, async ({ client }) => {
      const { rows } = await client.query<OrgRow & { role: Role }>(
        `SELECT o.id, o.name, o.slug, o.status, o.created_at, m.role
           FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active'
          ORDER BY o.name`,
        [userId],
      );
      return rows.map((r) => ({ organization: toOrganization(r), role: r.role }));
    });
  }

  async get(actor: Actor): Promise<OrganizationWithRole> {
    this.assert(actor, 'org.read');
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<OrgRow>(
          `SELECT id, name, slug, status, created_at FROM organizations WHERE id = $1`,
          [actor.orgId],
        );
        if (!rows[0]) throw notFound();
        return { organization: toOrganization(rows[0]), role: actor.role };
      },
    );
  }

  async update(
    actor: Actor,
    input: { name: string },
    meta: RequestMeta = {},
  ): Promise<Organization> {
    this.assert(actor, 'org.update');
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<OrgRow>(
          `UPDATE organizations SET name = $2, updated_at = $3 WHERE id = $1
         RETURNING id, name, slug, status, created_at`,
          [actor.orgId, input.name, this.now()],
        );
        if (!rows[0]) throw notFound();
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'organization.updated',
          targetType: 'organization',
          targetId: actor.orgId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { fields: ['name'] },
        });
        return toOrganization(rows[0]);
      },
    );
  }

  /**
   * Encerra a organização (só owner, confirmando o nome). Ela some para todos os membros na hora,
   * os convites pendentes são revogados e os dados são apagados após ORGANIZATION_PURGE_DELAY_SEC
   * pelo expurgo (advisor.purge_closed_organizations, chamado pelo worker).
   */
  async close(
    actor: Actor,
    input: { confirmName: string },
    meta: RequestMeta = {},
  ): Promise<ClosedOrganization> {
    this.assert(actor, 'org.close');
    const now = this.now();
    const purgeAfter = new Date(now.getTime() + ORGANIZATION_PURGE_DELAY_SEC * 1000);
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<OrgRow>(
          `SELECT id, name, slug, status, created_at FROM organizations
            WHERE id = $1 AND status = 'active' FOR UPDATE`,
          [actor.orgId],
        );
        const org = rows[0];
        if (!org) throw notFound();
        if (input.confirmName.trim() !== org.name) {
          throw new AppError(
            'validation',
            ErrorCodes.ORG_CLOSE_CONFIRMATION_MISMATCH,
            'Digite o nome da organização exatamente como aparece para confirmar.',
          );
        }
        const { rows: closed } = await client.query<OrgRow>(
          `UPDATE organizations
              SET status = 'closed', closed_at = $2, closed_by = $3, purge_after = $4, updated_at = $2
            WHERE id = $1
            RETURNING id, name, slug, status, created_at`,
          [actor.orgId, now, actor.userId, purgeAfter],
        );
        const { rowCount: revoked } = await client.query(
          `UPDATE invitations SET revoked_at = $2
            WHERE organization_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
          [actor.orgId, now],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'organization.closed',
          targetType: 'organization',
          targetId: actor.orgId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { purgeAfter: purgeAfter.toISOString(), invitationsRevoked: revoked ?? 0 },
        });
        await this.deps.hooks?.closing?.(
          client,
          { orgId: actor.orgId, userId: actor.userId },
          meta,
        );
        return {
          organization: toOrganization(closed[0]!),
          closedAt: now.toISOString(),
          purgeAfter: purgeAfter.toISOString(),
        };
      },
    );
  }

  /** Organizações encerradas, ainda dentro do prazo, em que o usuário é owner (podem ser reabertas). */
  async listClosedForUser(userId: string): Promise<ClosedOrganization[]> {
    return withTenant(this.deps.pool, { userId }, async ({ client }) => {
      const { rows } = await client.query<OrgRow & { closed_at: Date; purge_after: Date }>(
        `SELECT o.id, o.name, o.slug, o.status, o.created_at, o.closed_at, o.purge_after
           FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = $1 AND m.status = 'active' AND m.role = 'owner'
            AND o.status = 'closed' AND o.purge_after > $2
          ORDER BY o.purge_after`,
        [userId, this.now()],
      );
      return rows.map((r) => ({
        organization: toOrganization(r),
        closedAt: r.closed_at.toISOString(),
        purgeAfter: r.purge_after.toISOString(),
      }));
    });
  }

  /** Reabre uma organização encerrada dentro do prazo. Só owner; fora disso, 404. */
  async reopen(
    userId: string,
    orgId: string,
    meta: RequestMeta = {},
  ): Promise<OrganizationWithRole> {
    if (!isUuid(orgId)) throw notFound();
    const now = this.now();
    return withTenant(this.deps.pool, { orgId, userId }, async ({ client }) => {
      const { rows: owner } = await client.query(
        `SELECT 1 FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active'
            AND m.role = 'owner' AND o.status = 'closed' AND o.purge_after > $3
          FOR UPDATE OF o`,
        [orgId, userId, now],
      );
      if (!owner.length) throw notFound();
      const { rows } = await client.query<OrgRow>(
        `UPDATE organizations
            SET status = 'active', closed_at = NULL, closed_by = NULL, purge_after = NULL,
                updated_at = $2
          WHERE id = $1
          RETURNING id, name, slug, status, created_at`,
        [orgId, now],
      );
      await recordAudit(client, {
        organizationId: orgId,
        actorType: 'user',
        actorId: userId,
        action: 'organization.reopened',
        targetType: 'organization',
        targetId: orgId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
      return { organization: toOrganization(rows[0]!), role: 'owner' };
    });
  }

  async listMembers(actor: Actor, q: PageQuery): Promise<Page<Member>> {
    this.assert(actor, 'members.read');
    const after = decodeCursor(q.cursor);
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<{
          id: string;
          role: Role;
          created_at: Date;
          user_id: string;
          name: string;
          email: string;
        }>(
          `SELECT m.id, m.role, m.created_at, u.id AS user_id, u.name, u.email
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.organization_id = $1 AND m.status = 'active' AND ($2::uuid IS NULL OR m.id > $2)
          ORDER BY m.id
          LIMIT $3`,
          [actor.orgId, after, q.limit + 1],
        );
        return page(rows, q.limit, (r) => ({
          membershipId: r.id,
          user: { id: r.user_id, name: r.name, email: r.email },
          role: r.role,
          joinedAt: r.created_at.toISOString(),
        }));
      },
    );
  }

  async changeMemberRole(
    actor: Actor,
    membershipId: string,
    role: Role,
    meta: RequestMeta = {},
  ): Promise<Member> {
    this.assert(actor, 'members.manage');
    if (!isUuid(membershipId))
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Membro não encontrado.');
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const target = await this.lockMember(client, actor.orgId, membershipId);
        if (!canChangeRole(actor.role, target.role, role)) throw forbidden();
        if (target.role === role) return target.member;
        if (target.role === 'owner' && (await this.countOwners(client, actor.orgId)) <= 1)
          throw lastOwner();

        await client.query(`UPDATE memberships SET role = $2, updated_at = $3 WHERE id = $1`, [
          membershipId,
          role,
          this.now(),
        ]);
        if (role !== 'owner') await this.revokeIssuedBy(client, actor.orgId, target.member.user.id);
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'member.role_changed',
          targetType: 'membership',
          targetId: membershipId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { from: target.role, to: role },
        });
        return { ...target.member, role };
      },
    );
  }

  async removeMember(actor: Actor, membershipId: string, meta: RequestMeta = {}): Promise<void> {
    this.assert(actor, 'members.manage');
    if (!isUuid(membershipId))
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Membro não encontrado.');
    await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const target = await this.lockMember(client, actor.orgId, membershipId);
        if (!canRemoveMember(actor.role, target.role)) throw forbidden();
        if (target.role === 'owner' && (await this.countOwners(client, actor.orgId)) <= 1)
          throw lastOwner();
        await client.query(
          `UPDATE memberships SET status = 'removed', updated_at = $2 WHERE id = $1`,
          [membershipId, this.now()],
        );
        await this.revokeIssuedBy(client, actor.orgId, target.member.user.id);
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'member.removed',
          targetType: 'membership',
          targetId: membershipId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { role: target.role },
        });
      },
    );
  }

  async createInvitation(
    actor: Actor,
    input: CreateInvitationRequest,
    meta: RequestMeta = {},
  ): Promise<Invitation> {
    this.assert(actor, 'members.manage');
    const token = generateToken();
    const expiresAt = new Date(this.now().getTime() + INVITATION_TTL_SEC * 1000);

    const created = await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rowCount: already } = await client.query(
          `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.organization_id = $1 AND m.status = 'active' AND u.email = $2`,
          [actor.orgId, input.email],
        );
        if (already) {
          throw new AppError(
            'conflict',
            ErrorCodes.ORG_ALREADY_MEMBER,
            'Esta pessoa já é membro da organização.',
          );
        }
        // Convite pendente vencido não bloqueia: é revogado e substituído.
        await client.query(
          `UPDATE invitations SET revoked_at = $3
            WHERE organization_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL
              AND expires_at <= $3`,
          [actor.orgId, input.email, this.now()],
        );
        const id = newId();
        const { rows } = await client.query<{ id: string; created_at: Date }>(
          `INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT DO NOTHING
           RETURNING id, created_at`,
          [
            id,
            actor.orgId,
            input.email,
            input.role,
            hashToken(token),
            actor.userId,
            expiresAt,
            this.now(),
          ],
        );
        if (!rows[0]) {
          throw new AppError(
            'conflict',
            ErrorCodes.INVITATION_ALREADY_PENDING,
            'Já existe um convite pendente para este e-mail.',
          );
        }
        const { rows: ctx } = await client.query<{ org_name: string; inviter_name: string }>(
          `SELECT o.name AS org_name, u.name AS inviter_name
             FROM organizations o, users u WHERE o.id = $1 AND u.id = $2`,
          [actor.orgId, actor.userId],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'invitation.created',
          targetType: 'invitation',
          targetId: id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { role: input.role },
        });
        return {
          id,
          createdAt: rows[0].created_at,
          orgName: ctx[0]!.org_name,
          inviterName: ctx[0]!.inviter_name,
        };
      },
    );

    let emailQueued = true;
    try {
      await this.deps.outbox.enqueue({
        template: 'organization_invitation',
        to: input.email,
        locale: 'pt-BR',
        orgId: actor.orgId,
        data: {
          inviterName: created.inviterName,
          organizationName: created.orgName,
          role: input.role,
          invitationUrl: `${this.deps.appUrl}/convites/aceitar#token=${encodeURIComponent(token)}`,
        },
      });
    } catch (err) {
      emailQueued = false;
      // O convite existe; pode ser revogado e refeito. Não desfaz por causa do e-mail.
      this.deps.logger.error(
        { err, requestId: meta.requestId },
        'falha ao enfileirar e-mail de convite',
      );
    }
    return {
      id: created.id,
      email: input.email,
      role: input.role,
      expiresAt: expiresAt.toISOString(),
      createdAt: created.createdAt.toISOString(),
      emailQueued,
    };
  }

  async listInvitations(actor: Actor): Promise<Invitation[]> {
    this.assert(actor, 'members.manage');
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<{
          id: string;
          email: string;
          role: Invitation['role'];
          expires_at: Date;
          created_at: Date;
        }>(
          `SELECT id, email, role, expires_at, created_at FROM invitations
          WHERE organization_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2
          ORDER BY created_at DESC`,
          [actor.orgId, this.now()],
        );
        return rows.map((r) => ({
          id: r.id,
          email: r.email,
          role: r.role,
          expiresAt: r.expires_at.toISOString(),
          createdAt: r.created_at.toISOString(),
        }));
      },
    );
  }

  async revokeInvitation(
    actor: Actor,
    invitationId: string,
    meta: RequestMeta = {},
  ): Promise<void> {
    this.assert(actor, 'members.manage');
    const invalid = () =>
      new AppError('not_found', ErrorCodes.NOT_FOUND, 'Convite não encontrado.');
    if (!isUuid(invitationId)) throw invalid();
    await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rowCount } = await client.query(
          `UPDATE invitations SET revoked_at = $3
          WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
          [invitationId, actor.orgId, this.now()],
        );
        if (!rowCount) throw invalid();
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'invitation.revoked',
          targetType: 'invitation',
          targetId: invitationId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
        });
      },
    );
  }

  /**
   * Aceite: o convidado ainda não é membro, então o acesso à linha do convite vem do hash
   * do token (política RLS). Só depois de validar o convite o contexto passa a ser a organização.
   */
  /** Convite para quem tem o link (T-154). Só leitura: abrir não aceita nem marca nada. */
  async previewInvitation(token: string): Promise<InvitationPreview> {
    const tokenHash = hashToken(token);
    return withTenant(this.deps.pool, { invitationTokenHash: tokenHash }, async ({ client }) => {
      const { rows } = await client.query<{
        organization_id: string;
        email: string;
        role: InvitationPreview['role'];
        invited_by: string | null;
        expires_at: Date;
      }>(
        `SELECT organization_id, email, role, invited_by, expires_at FROM invitations
          WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
        [tokenHash, this.now()],
      );
      const inv = rows[0];
      if (inv) {
        // Só depois de o token provar o convite: o contexto passa a ser a organização dele.
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [inv.organization_id]);
        const { rows: org } = await client.query<{ name: string; inviter: string | null }>(
          `SELECT o.name, u.name AS inviter
             FROM organizations o
             LEFT JOIN memberships m ON m.organization_id = o.id AND m.user_id = $2
                  AND m.status = 'active'
             LEFT JOIN users u ON u.id = m.user_id
            WHERE o.id = $1 AND o.status <> 'closed'`,
          [inv.organization_id, inv.invited_by],
        );
        if (org[0]) {
          return {
            organizationName: org[0].name,
            inviterName: org[0].inviter,
            email: inv.email,
            role: inv.role,
            expiresAt: inv.expires_at.toISOString(),
          };
        }
      }
      throw new AppError(
        'validation',
        ErrorCodes.INVITATION_INVALID,
        'Convite inválido, expirado ou já utilizado.',
      );
    });
  }

  async acceptInvitation(
    userId: string,
    token: string,
    meta: RequestMeta = {},
  ): Promise<OrganizationWithRole> {
    const tokenHash = hashToken(token);
    return withTenant(
      this.deps.pool,
      { userId, invitationTokenHash: tokenHash },
      async ({ client }) => {
        const invalid = () =>
          new AppError(
            'validation',
            ErrorCodes.INVITATION_INVALID,
            'Convite inválido, expirado ou já utilizado.',
          );
        const { rows } = await client.query<{
          id: string;
          organization_id: string;
          email: string;
          role: Role;
          expires_at: Date;
        }>(
          `SELECT id, organization_id, email, role, expires_at FROM invitations
          WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL
          FOR UPDATE`,
          [tokenHash],
        );
        const inv = rows[0];
        if (!inv || inv.expires_at <= this.now()) throw invalid();

        const { rows: users } = await client.query<{
          email: string;
          email_verified_at: Date | null;
        }>(`SELECT email, email_verified_at FROM users WHERE id = $1 AND status = 'active'`, [
          userId,
        ]);
        const user = users[0];
        if (!user)
          throw new AppError(
            'unauthenticated',
            ErrorCodes.AUTH_UNAUTHENTICATED,
            'Não autenticado.',
          );
        if (user.email.toLowerCase() !== inv.email.toLowerCase()) {
          throw new AppError(
            'forbidden',
            ErrorCodes.INVITATION_EMAIL_MISMATCH,
            'Este convite foi enviado para outro e-mail. Entre com a conta do e-mail convidado.',
          );
        }
        if (!user.email_verified_at) {
          throw new AppError(
            'forbidden',
            ErrorCodes.AUTH_EMAIL_NOT_VERIFIED,
            'Confirme seu e-mail antes de aceitar o convite.',
          );
        }

        // A partir daqui o contexto é a organização do convite (validado acima).
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [inv.organization_id]);
        const { rows: m } = await client.query<{ id: string }>(
          `INSERT INTO memberships (id, organization_id, user_id, role, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (organization_id, user_id)
           DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = EXCLUDED.updated_at
           WHERE memberships.status = 'removed'
         RETURNING id`,
          [newId(), inv.organization_id, userId, inv.role, this.now()],
        );
        if (!m[0]) {
          throw new AppError(
            'conflict',
            ErrorCodes.ORG_ALREADY_MEMBER,
            'Você já é membro desta organização.',
          );
        }
        await client.query(`UPDATE invitations SET accepted_at = $2 WHERE id = $1`, [
          inv.id,
          this.now(),
        ]);
        await recordAudit(client, {
          organizationId: inv.organization_id,
          actorType: 'user',
          actorId: userId,
          action: 'invitation.accepted',
          targetType: 'membership',
          targetId: m[0].id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { role: inv.role, invitationId: inv.id },
        });
        const { rows: org } = await client.query<OrgRow>(
          `SELECT id, name, slug, status, created_at FROM organizations WHERE id = $1`,
          [inv.organization_id],
        );
        return { organization: toOrganization(org[0]!), role: inv.role };
      },
    );
  }

  async listAuditLogs(actor: Actor, q: PageQuery): Promise<Page<AuditLogEntry>> {
    this.assert(actor, 'audit.read');
    const before = decodeCursor(q.cursor);
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<{
          id: string;
          actor_type: string;
          actor_id: string | null;
          action: string;
          target_type: string | null;
          target_id: string | null;
          metadata: Record<string, unknown>;
          occurred_at: Date;
        }>(
          `SELECT id, actor_type, actor_id, action, target_type, target_id, metadata, occurred_at
           FROM audit_logs
          WHERE organization_id = $1 AND ($2::uuid IS NULL OR id < $2)
          ORDER BY id DESC
          LIMIT $3`,
          [actor.orgId, before, q.limit + 1],
        );
        return page(rows, q.limit, (r) => ({
          id: r.id,
          actorType: r.actor_type,
          actorId: r.actor_id,
          action: r.action,
          targetType: r.target_type,
          targetId: r.target_id,
          metadata: r.metadata,
          occurredAt: r.occurred_at.toISOString(),
        }));
      },
    );
  }

  /**
   * Quem sai ou muda de papel não deixa porta aberta: convites e comandos de instalação que a pessoa
   * gerou e ninguém usou deixam de valer.
   */
  private async revokeIssuedBy(client: pg.PoolClient, orgId: string, userId: string) {
    await client.query(
      `UPDATE invitations SET revoked_at = $3
        WHERE organization_id = $1 AND invited_by = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [orgId, userId, this.now()],
    );
    await client.query(
      `UPDATE agent_enrollment_tokens SET revoked_at = $3
        WHERE organization_id = $1 AND created_by = $2 AND used_at IS NULL AND revoked_at IS NULL`,
      [orgId, userId, this.now()],
    );
  }

  private async lockMember(client: pg.PoolClient, orgId: string, membershipId: string) {
    const { rows } = await client.query<{
      id: string;
      role: Role;
      created_at: Date;
      user_id: string;
      name: string;
      email: string;
    }>(
      `SELECT m.id, m.role, m.created_at, u.id AS user_id, u.name, u.email
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.id = $1 AND m.organization_id = $2 AND m.status = 'active'
        FOR UPDATE OF m`,
      [membershipId, orgId],
    );
    const r = rows[0];
    if (!r) throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Membro não encontrado.');
    const member: Member = {
      membershipId: r.id,
      user: { id: r.user_id, name: r.name, email: r.email },
      role: r.role,
      joinedAt: r.created_at.toISOString(),
    };
    return { role: r.role, member };
  }

  /** Conta owners ativos travando as linhas: duas remoções simultâneas não zeram os owners. */
  private async countOwners(client: pg.PoolClient, orgId: string): Promise<number> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM memberships WHERE organization_id = $1 AND role = 'owner' AND status = 'active' FOR UPDATE`,
      [orgId],
    );
    return rows.length;
  }
}
