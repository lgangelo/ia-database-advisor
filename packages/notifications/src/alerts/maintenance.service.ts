import { recordAudit } from '@advisor/audit';
import {
  ErrorCodes,
  type ListMaintenanceWindowsResponse,
  type MaintenanceTarget,
  type MaintenanceWindow,
  MAX_MAINTENANCE_WINDOWS,
  type SaveMaintenanceWindowRequest,
} from '@advisor/contracts';
import { AppError, isUuid, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import type { AlertActor, AlertMeta } from './destinations.service';

type Client = pg.PoolClient;

interface Row {
  id: string;
  name: string;
  instance_id: string | null;
  agent_id: string | null;
  target_name: string;
  kind: 'once' | 'weekly';
  timezone: string;
  start_local: string | null;
  end_local: string | null;
  weekdays: number[] | null;
  start_time: string | null;
  end_time: string | null;
  ended: boolean;
  active_until: Date | null;
  created_by_name: string | null;
}

/** Banco removido ou servidor revogado: a janela não vale para mais nada e sai da lista. */
const SELECT = `SELECT w.id, w.name, w.instance_id, w.agent_id, coalesce(i.name, g.name) AS target_name,
    w.kind, w.timezone,
    to_char(w.starts_at AT TIME ZONE w.timezone, 'YYYY-MM-DD"T"HH24:MI') AS start_local,
    to_char(w.ends_at AT TIME ZONE w.timezone, 'YYYY-MM-DD"T"HH24:MI') AS end_local,
    w.weekdays, to_char(w.start_time, 'HH24:MI') AS start_time, to_char(w.end_time, 'HH24:MI') AS end_time,
    coalesce(w.ends_at <= now(), false) AS ended, maintenance_until(w, now()) AS active_until,
    (SELECT left(u.name, 80) FROM users u JOIN memberships m ON m.user_id = u.id
        AND m.organization_id = w.organization_id AND m.status = 'active'
      WHERE u.id = w.created_by) AS created_by_name
  FROM maintenance_windows w
  LEFT JOIN database_instances i ON i.id = w.instance_id AND i.deleted_at IS NULL
  LEFT JOIN agents g ON g.id = w.agent_id AND g.revoked_at IS NULL
 WHERE w.organization_id = $1 AND (i.id IS NOT NULL OR g.id IS NOT NULL)`;

const notFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Janela de manutenção não encontrada.');

function toDto(r: Row): MaintenanceWindow {
  return {
    id: r.id,
    name: r.name,
    target: {
      type: r.instance_id ? 'instance' : 'server',
      id: (r.instance_id ?? r.agent_id)!,
      name: r.target_name,
    },
    schedule:
      r.kind === 'once'
        ? { kind: 'once', timezone: r.timezone, start: r.start_local!, end: r.end_local! }
        : {
            kind: 'weekly',
            timezone: r.timezone,
            weekdays: r.weekdays!,
            startTime: r.start_time!,
            endTime: r.end_time!,
          },
    state: r.active_until ? 'active' : r.ended ? 'ended' : 'scheduled',
    activeUntil: r.active_until?.toISOString() ?? null,
    createdBy: r.created_by_name,
  };
}

/**
 * Janelas de manutenção (E10-28, T-158). O papel (`alerts.manage`) é conferido na API; quem segura
 * e solta os alertas é o AlertDispatcher, com a mesma função SQL usada aqui.
 */
export class MaintenanceWindowsService {
  constructor(private readonly deps: { pool: pg.Pool }) {}

  async list(actor: AlertActor): Promise<ListMaintenanceWindowsResponse> {
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query<Row>(`${SELECT} ORDER BY w.created_at DESC, w.id`, [
        actor.orgId,
      ]);
      return { items: rows.map(toDto) };
    });
  }

  async create(
    actor: AlertActor,
    input: SaveMaintenanceWindowRequest,
    meta: AlertMeta = {},
  ): Promise<MaintenanceWindow> {
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      // Trava a organização: duas criações simultâneas não passam juntas do limite.
      await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM maintenance_windows WHERE organization_id = $1',
        [actor.orgId],
      );
      if (Number(rows[0]!.n) >= MAX_MAINTENANCE_WINDOWS) {
        throw new AppError(
          'unprocessable',
          ErrorCodes.MAINTENANCE_LIMIT_REACHED,
          `São no máximo ${MAX_MAINTENANCE_WINDOWS} janelas. Remova as que já terminaram.`,
        );
      }
      await this.assertTarget(client, actor.orgId, input.target);
      const id = newId();
      await this.write(client, 'insert', id, actor, input);
      await this.audit(client, actor, meta, 'created', id, { window: summaryOf(input) });
      return this.find(client, actor.orgId, id);
    });
  }

  async update(
    actor: AlertActor,
    id: string,
    input: SaveMaintenanceWindowRequest,
    meta: AlertMeta = {},
  ): Promise<MaintenanceWindow> {
    if (!isUuid(id)) throw notFound();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const before = await this.find(client, actor.orgId, id);
      await this.assertTarget(client, actor.orgId, input.target);
      await this.write(client, 'update', id, actor, input);
      await this.recheckHeld(client, actor.orgId);
      await this.audit(client, actor, meta, 'updated', id, {
        before: summaryOf(before),
        after: summaryOf(input),
      });
      return this.find(client, actor.orgId, id);
    });
  }

  async remove(actor: AlertActor, id: string, meta: AlertMeta = {}): Promise<void> {
    if (!isUuid(id)) throw notFound();
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const before = await this.find(client, actor.orgId, id);
      const { rowCount } = await client.query(
        'DELETE FROM maintenance_windows WHERE id = $1 AND organization_id = $2',
        [id, actor.orgId],
      );
      // Outra pessoa apagou no meio: só uma remoção vai para a auditoria.
      if (!rowCount) throw notFound();
      await this.recheckHeld(client, actor.orgId);
      await this.audit(client, actor, meta, 'removed', id, { window: summaryOf(before) });
    });
  }

  private async find(client: Client, orgId: string, id: string): Promise<MaintenanceWindow> {
    const { rows } = await client.query<Row>(`${SELECT} AND w.id = $2`, [orgId, id]);
    if (!rows[0]) throw notFound();
    return toDto(rows[0]);
  }

  private async assertTarget(client: Client, orgId: string, t: MaintenanceTarget): Promise<void> {
    const { rowCount } = await client.query(
      t.type === 'instance'
        ? 'SELECT 1 FROM database_instances WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL'
        : 'SELECT 1 FROM agents WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL',
      [t.id, orgId],
    );
    if (!rowCount) {
      throw new AppError(
        'not_found',
        ErrorCodes.NOT_FOUND,
        t.type === 'instance' ? 'Banco não encontrado.' : 'Servidor não encontrado.',
      );
    }
  }

  private async write(
    client: Client,
    mode: 'insert' | 'update',
    id: string,
    actor: AlertActor,
    { name, target, schedule: s }: SaveMaintenanceWindowRequest,
  ): Promise<void> {
    const once = s.kind === 'once' ? s : null;
    const weekly = s.kind === 'weekly' ? s : null;
    const values = [
      id,
      actor.orgId,
      target.type === 'instance' ? target.id : null,
      target.type === 'server' ? target.id : null,
      name,
      s.kind,
      s.timezone,
      once?.start ?? null,
      once?.end ?? null,
      weekly?.weekdays ?? null,
      weekly?.startTime ?? null,
      weekly?.endTime ?? null,
    ];
    try {
      const { rows } = await client.query<{ ended: boolean }>(
        mode === 'insert'
          ? `INSERT INTO maintenance_windows (id, organization_id, instance_id, agent_id, name, kind,
               timezone, starts_at, ends_at, weekdays, start_time, end_time, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamp AT TIME ZONE $7,
               $9::timestamp AT TIME ZONE $7, $10::smallint[], $11::time, $12::time, $13)
             RETURNING coalesce(ends_at <= now(), false) AS ended`
          : `UPDATE maintenance_windows SET instance_id = $3, agent_id = $4, name = $5, kind = $6,
               timezone = $7, starts_at = $8::timestamp AT TIME ZONE $7,
               ends_at = $9::timestamp AT TIME ZONE $7, weekdays = $10::smallint[],
               start_time = $11::time, end_time = $12::time, updated_at = now()
             WHERE id = $1 AND organization_id = $2
             RETURNING coalesce(ends_at <= now(), false) AS ended`,
        mode === 'insert' ? [...values, actor.userId] : values,
      );
      if (!rows[0]) throw notFound();
      if (rows[0].ended) throw invalidSchedule('Este horário já passou. Escolha um fim no futuro.');
    } catch (err) {
      const code = (err as { code?: string }).code;
      // 22023: o PostgreSQL não conhece o fuso. 23514: horário que some na virada do horário de verão.
      if (code === '22023') throw invalidSchedule('Fuso horário desconhecido.');
      if (code === '23514') throw invalidSchedule('O fim precisa ser depois do início.');
      throw err;
    }
  }

  /** Janela encurtada ou apagada: o que estava segurado volta a ser olhado já na próxima rodada. */
  private async recheckHeld(client: Client, orgId: string): Promise<void> {
    await client.query(
      `UPDATE alert_events SET held_until = now()
        WHERE organization_id = $1 AND processed_at IS NULL AND held_until > now()`,
      [orgId],
    );
  }

  private audit(
    client: Client,
    actor: AlertActor,
    meta: AlertMeta,
    verb: 'created' | 'updated' | 'removed',
    id: string,
    metadata: Record<string, unknown>,
  ) {
    return recordAudit(client, {
      organizationId: actor.orgId,
      actorType: 'user',
      actorId: actor.userId,
      action: `maintenance_window.${verb}`,
      targetType: 'maintenance_window',
      targetId: id,
      requestId: meta.requestId ?? null,
      ip: meta.ip ?? null,
      metadata,
    });
  }
}

const invalidSchedule = (message: string) =>
  new AppError('unprocessable', ErrorCodes.MAINTENANCE_SCHEDULE_INVALID, message);

const summaryOf = (w: SaveMaintenanceWindowRequest) => ({
  name: w.name,
  target: { type: w.target.type, id: w.target.id },
  schedule: w.schedule,
});
