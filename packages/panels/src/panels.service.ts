import { recordAudit } from '@advisor/audit';
import {
  type CreatePanelRequest,
  ErrorCodes,
  type ListPanelsResponse,
  type Panel,
  PANEL_LAYOUT_VERSION,
  type PanelLayout,
  panelLayoutSchema,
  type PanelSummary,
  type PanelVisibility,
  type UpdatePanelRequest,
} from '@advisor/contracts';
import { AppError, isUuid, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { EntitlementService } from '@advisor/entitlements';
import type pg from 'pg';

type Queryable = Pick<pg.PoolClient, 'query'>;

export interface PanelsServiceDeps {
  pool: pg.Pool;
  entitlements: EntitlementService;
}

export interface PanelActor {
  orgId: string;
  userId: string;
  /** O papel pode compartilhar com a organização (`panels.share`)? O controller resolve. */
  canShare: boolean;
}

interface Meta {
  requestId?: string;
  ip?: string;
}

interface PanelRow {
  id: string;
  name: string;
  visibility: PanelVisibility;
  owner_user_id: string;
  owner_name: string;
  layout_version: number;
  layout: unknown;
  revision: number;
  updated_at: Date;
}

const COLUMNS = `p.id, p.name, p.visibility, p.owner_user_id, u.name AS owner_name, p.layout_version,
  p.layout, p.revision, p.updated_at`;
const FROM = `FROM panels p JOIN users u ON u.id = p.owner_user_id`;

const EMPTY_LAYOUT: PanelLayout = { version: PANEL_LAYOUT_VERSION, widgets: [] };

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Painel não encontrado.');

/**
 * Layout gravado → formato atual. Hoje só existe a versão 1; uma versão futura acrescenta aqui a
 * conversão da anterior. O que não converte volta como `null` com o motivo, sem derrubar a tela.
 */
export function readStoredLayout(
  version: number,
  raw: unknown,
): { layout: PanelLayout | null; error: string | null } {
  if (version !== PANEL_LAYOUT_VERSION) {
    return {
      layout: null,
      error: `Este painel foi salvo num formato antigo (versão ${version}) que não é mais aberto. Salve um layout novo por cima.`,
    };
  }
  const parsed = panelLayoutSchema.safeParse(raw);
  return parsed.success
    ? { layout: parsed.data, error: null }
    : { layout: null, error: 'O layout gravado deste painel não é válido. Salve um layout novo.' };
}

/** Layout vindo do cliente: versão diferente → 422; resto inválido → 400 com os campos. */
export function parseIncomingLayout(
  raw: { version: number } & Record<string, unknown>,
): PanelLayout {
  if (raw.version !== PANEL_LAYOUT_VERSION) {
    throw new AppError(
      'unprocessable',
      ErrorCodes.PANEL_LAYOUT_VERSION,
      `Formato de layout não aceito (versão ${raw.version}; a atual é ${PANEL_LAYOUT_VERSION}). Recarregue a página.`,
    );
  }
  const parsed = panelLayoutSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('validation', ErrorCodes.VALIDATION_FAILED, 'Layout inválido.', {
      errors: parsed.error.issues.slice(0, 20).map((i) => ({
        path: ['layout', ...i.path].join('.'),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

function toSummary(r: PanelRow, userId: string): PanelSummary {
  const widgets =
    r.layout &&
    typeof r.layout === 'object' &&
    Array.isArray((r.layout as { widgets?: unknown }).widgets)
      ? (r.layout as { widgets: unknown[] }).widgets.length
      : 0;
  return {
    id: r.id,
    name: r.name,
    visibility: r.visibility,
    owner: { id: r.owner_user_id, name: r.owner_name },
    mine: r.owner_user_id === userId,
    widgets,
    revision: r.revision,
    updatedAt: r.updated_at.toISOString(),
  };
}

function toPanel(r: PanelRow, userId: string): Panel {
  const { layout, error } = readStoredLayout(r.layout_version, r.layout);
  return { ...toSummary(r, userId), layout, layoutError: error };
}

/**
 * Painéis personalizáveis (E10-08). Isolamento por RLS (organização do contexto; privados só do
 * dono) e, além disso, cada consulta filtra pelo id pedido. Só o dono altera ou remove.
 */
export class PanelsService {
  constructor(private readonly deps: PanelsServiceDeps) {}

  async list(actor: PanelActor): Promise<ListPanelsResponse> {
    const policy = await this.deps.entitlements.policyFor(actor.orgId);
    const items = await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const { rows } = await client.query<PanelRow>(
          `SELECT ${COLUMNS} ${FROM} WHERE p.deleted_at IS NULL
            ORDER BY (p.owner_user_id = $1) DESC, lower(p.name), p.id`,
          [actor.userId],
        );
        return rows.map((r) => toSummary(r, actor.userId));
      },
    );
    return {
      items,
      limits: { panels: policy.limits['panels.max'], widgets: policy.limits['panels.max_widgets'] },
    };
  }

  async get(actor: PanelActor, id: string): Promise<Panel> {
    if (!isUuid(id)) throw notFound();
    const row = await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => this.find(client, id),
    );
    if (!row) throw notFound();
    return toPanel(row, actor.userId);
  }

  async create(actor: PanelActor, input: CreatePanelRequest, meta: Meta = {}): Promise<Panel> {
    const layout = input.layout ? parseIncomingLayout(input.layout) : EMPTY_LAYOUT;
    if (input.visibility === 'organization') this.assertCanShare(actor);
    await this.assertWidgetLimit(actor.orgId, layout);
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        // Trava a organização: duas criações simultâneas não passam juntas do limite.
        await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
        const { rows: used } = await client.query<{ n: string }>(
          `SELECT advisor.count_panels($1) AS n`,
          [actor.orgId],
        );
        await this.deps.entitlements.assertWithinLimit(
          actor.orgId,
          'panels.max',
          Number(used[0]!.n),
          1,
          client,
        );
        await this.assertInstances(client, layout);
        const id = newId();
        await client.query(
          `INSERT INTO panels (id, organization_id, owner_user_id, name, visibility, layout_version, layout)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, actor.orgId, actor.userId, input.name, input.visibility, layout.version, layout],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'panel.created',
          targetType: 'panel',
          targetId: id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { visibility: input.visibility, widgets: layout.widgets.length },
        });
        return toPanel((await this.find(client, id))!, actor.userId);
      },
    );
  }

  async update(
    actor: PanelActor,
    id: string,
    input: UpdatePanelRequest,
    meta: Meta = {},
  ): Promise<Panel> {
    if (!isUuid(id)) throw notFound();
    const layout = input.layout ? parseIncomingLayout(input.layout) : undefined;
    if (input.visibility === 'organization') this.assertCanShare(actor);
    if (layout) await this.assertWidgetLimit(actor.orgId, layout);
    return withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const cur = await this.lockOwned(client, actor, id, 'Só o dono altera este painel.');
        if (cur.revision !== input.revision) {
          throw new AppError(
            'conflict',
            ErrorCodes.PANEL_REVISION_CONFLICT,
            'O painel foi alterado em outra aba ou por outra pessoa. Recarregue para ver a versão atual.',
            { revision: cur.revision },
          );
        }
        if (layout) await this.assertInstances(client, layout);
        const name = input.name ?? cur.name;
        const visibility = input.visibility ?? cur.visibility;
        await client.query(
          `UPDATE panels SET name = $2, visibility = $3,
                  layout_version = COALESCE($4, layout_version), layout = COALESCE($5, layout),
                  revision = revision + 1, updated_at = now()
            WHERE id = $1 AND deleted_at IS NULL`,
          [id, name, visibility, layout?.version ?? null, layout ?? null],
        );
        // Auditoria só do que muda acesso (compartilhar); mexer no layout é frequente e privado.
        if (visibility !== cur.visibility) {
          await recordAudit(client, {
            organizationId: actor.orgId,
            actorType: 'user',
            actorId: actor.userId,
            action: visibility === 'organization' ? 'panel.shared' : 'panel.unshared',
            targetType: 'panel',
            targetId: id,
            requestId: meta.requestId ?? null,
            ip: meta.ip ?? null,
            metadata: { name },
          });
        }
        return toPanel((await this.find(client, id))!, actor.userId);
      },
    );
  }

  async remove(actor: PanelActor, id: string, meta: Meta = {}): Promise<void> {
    if (!isUuid(id)) throw notFound();
    await withTenant(
      this.deps.pool,
      { orgId: actor.orgId, userId: actor.userId },
      async ({ client }) => {
        const cur = await this.lockOwned(client, actor, id, 'Só o dono remove este painel.');
        await client.query(
          `UPDATE panels SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL`,
          [id],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'panel.removed',
          targetType: 'panel',
          targetId: id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { name: cur.name, visibility: cur.visibility },
        });
      },
    );
  }

  private async find(client: Queryable, id: string, lock = false): Promise<PanelRow | undefined> {
    const { rows } = await client.query<PanelRow>(
      `SELECT ${COLUMNS} ${FROM} WHERE p.id = $1 AND p.deleted_at IS NULL${lock ? ' FOR UPDATE OF p' : ''}`,
      [id],
    );
    return rows[0];
  }

  /**
   * Trava o painel para alterar. A posse é conferida antes, sem trava: o FOR UPDATE passa pela
   * política de UPDATE do RLS e esconderia do não dono um painel compartilhado (404 em vez de 403).
   */
  private async lockOwned(
    client: Queryable,
    actor: PanelActor,
    id: string,
    message: string,
  ): Promise<PanelRow> {
    const seen = await this.find(client, id);
    if (!seen) throw notFound();
    if (seen.owner_user_id !== actor.userId) {
      throw new AppError('forbidden', ErrorCodes.ORG_FORBIDDEN, message);
    }
    const row = await this.find(client, id, true);
    if (!row) throw notFound();
    return row;
  }

  private assertCanShare(actor: PanelActor): void {
    if (!actor.canShare) {
      throw new AppError(
        'forbidden',
        ErrorCodes.ORG_FORBIDDEN,
        'Seu papel não compartilha painéis com a organização.',
      );
    }
  }

  private async assertWidgetLimit(orgId: string, layout: PanelLayout): Promise<void> {
    await this.deps.entitlements.assertWithinLimit(
      orgId,
      'panels.max_widgets',
      0,
      layout.widgets.length,
    );
  }

  /** Widget fixado num banco: o banco tem de ser desta organização (RLS) e não removido. */
  private async assertInstances(client: Queryable, layout: PanelLayout): Promise<void> {
    const ids = [
      ...new Set(layout.widgets.map((w) => w.instanceId).filter((x): x is string => !!x)),
    ];
    if (!ids.length) return;
    const { rows } = await client.query<{ id: string }>(
      'SELECT id FROM database_instances WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
      [ids],
    );
    const known = new Set(rows.map((r) => r.id));
    const missing = ids.filter((x) => !known.has(x));
    if (missing.length) {
      throw new AppError(
        'unprocessable',
        ErrorCodes.PANEL_INSTANCE_UNKNOWN,
        'Um widget aponta para um banco que não existe nesta organização.',
      );
    }
  }
}
