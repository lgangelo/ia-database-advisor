import { recordAudit } from '@advisor/audit';
import {
  type CreateInstanceRequest,
  type DatabaseEngine,
  type DatabaseInstance,
  ErrorCodes,
  type InstanceEnvironment,
  type UpdateInstanceRequest,
} from '@advisor/contracts';
import { AppError, isUuid, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { EntitlementService } from '@advisor/entitlements';
import type pg from 'pg';

type Queryable = Pick<pg.PoolClient, 'query'>;

interface InstanceRow {
  id: string;
  agent_id: string;
  name: string;
  engine: DatabaseEngine;
  environment: InstanceEnvironment;
  collection_interval_seconds: number | null;
  created_at: Date;
}

const COLUMNS = `id, agent_id, name, engine, environment, collection_interval_seconds, created_at`;

function toInstance(r: InstanceRow): DatabaseInstance {
  return {
    id: r.id,
    agentId: r.agent_id,
    name: r.name,
    engine: r.engine,
    environment: r.environment,
    collectionIntervalSeconds: r.collection_interval_seconds,
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * Bancos de um agente, dentro de uma transação que já está no contexto da organização.
 * Usado pela config remota (agents) e pela ingestão (telemetry): o filtro por organização vem
 * do RLS, o filtro por agente vem daqui.
 */
export async function listInstancesOfAgent(
  client: Queryable,
  agentId: string,
): Promise<DatabaseInstance[]> {
  const { rows } = await client.query<InstanceRow>(
    `SELECT ${COLUMNS} FROM database_instances
      WHERE agent_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
    [agentId],
  );
  return rows.map(toInstance);
}

const agentNotFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Agente não encontrado.');

const instanceNotFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');

export interface InstancesServiceDeps {
  pool: pg.Pool;
  entitlements: EntitlementService;
}

export interface InstanceActor {
  orgId: string;
  userId: string;
}

/**
 * Cadastro mínimo de bancos (nome, engine, ambiente, intervalo) para a config remota e a ingestão.
 * Credencial do banco do cliente nunca passa por aqui (ONBOARDING §3, D-08). O fluxo completo de
 * "adicionar banco" (script de usuário, teste de permissões) é da Sprint 5 (E09-22).
 */
export class InstancesService {
  constructor(private readonly deps: InstancesServiceDeps) {}

  /** Agente inexistente ou de outra organização → 404; revogado → 409 AGENT_REVOKED. */
  async create(
    actor: InstanceActor,
    agentId: string,
    input: CreateInstanceRequest,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<DatabaseInstance> {
    if (!isUuid(agentId)) throw agentNotFound();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      // Trava a organização: duas criações simultâneas não passam juntas do limite.
      await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
      // Agente ativo conferido aqui, com FOR SHARE: uma revogação simultânea espera esta
      // transação (ou vence antes dela), e nenhum banco novo fica pendurado em agente revogado.
      const { rows: agent } = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM agents WHERE id = $1 FOR SHARE',
        [agentId],
      );
      if (!agent[0]) throw agentNotFound();
      if (agent[0].revoked_at) {
        throw new AppError('conflict', ErrorCodes.AGENT_REVOKED, 'Agente revogado.');
      }
      const { rows: used } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM database_instances WHERE organization_id = $1 AND deleted_at IS NULL',
        [actor.orgId],
      );
      await this.deps.entitlements.assertWithinLimit(
        actor.orgId,
        'instances.max',
        Number(used[0]!.n),
        1,
        client,
      );
      const id = newId();
      try {
        const { rows } = await client.query<InstanceRow>(
          `INSERT INTO database_instances
             (id, organization_id, agent_id, name, engine, environment, collection_interval_seconds, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
          [
            id,
            actor.orgId,
            agentId,
            input.name,
            input.engine,
            input.environment,
            input.collectionIntervalSeconds ?? null,
            actor.userId,
          ],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'instance.created',
          targetType: 'database_instance',
          targetId: id,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: { agentId, engine: input.engine, environment: input.environment },
        });
        return toInstance(rows[0]!);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError(
            'conflict',
            ErrorCodes.INSTANCE_NAME_TAKEN,
            'Já existe um banco com este nome na organização.',
          );
        }
        throw err;
      }
    });
  }

  /**
   * Edita nome, ambiente, intervalo e, só antes da primeira coleta válida, a engine. Banco de outra
   * organização ou removido → 404. Auditado com os campos alterados (antes e depois).
   */
  async update(
    actor: InstanceActor,
    instanceId: string,
    input: UpdateInstanceRequest,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<DatabaseInstance> {
    if (!isUuid(instanceId)) throw instanceNotFound();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows: cur } = await client.query<InstanceRow & { first_collection_at: Date | null }>(
        `SELECT ${COLUMNS}, first_collection_at FROM database_instances
          WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [instanceId],
      );
      const before = cur[0];
      if (!before) throw instanceNotFound();
      if (input.engine && input.engine !== before.engine && before.first_collection_at) {
        throw new AppError(
          'conflict',
          ErrorCodes.INSTANCE_ENGINE_LOCKED,
          'A engine não muda depois da primeira coleta: remova o banco e cadastre de novo.',
        );
      }
      const next = {
        name: input.name ?? before.name,
        engine: input.engine ?? before.engine,
        environment: input.environment ?? before.environment,
        collection_interval_seconds:
          input.collectionIntervalSeconds === undefined
            ? before.collection_interval_seconds
            : input.collectionIntervalSeconds,
      };
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
        (k) => next[k] !== before[k],
      );
      if (!changed.length) return toInstance(before);
      try {
        const { rows } = await client.query<InstanceRow>(
          `UPDATE database_instances
              SET name = $2, engine = $3, environment = $4, collection_interval_seconds = $5,
                  updated_at = now()
            WHERE id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
          [instanceId, next.name, next.engine, next.environment, next.collection_interval_seconds],
        );
        await recordAudit(client, {
          organizationId: actor.orgId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'instance.updated',
          targetType: 'database_instance',
          targetId: instanceId,
          requestId: meta.requestId ?? null,
          ip: meta.ip ?? null,
          metadata: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: next[k] }])),
        });
        return toInstance(rows[0]!);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError(
            'conflict',
            ErrorCodes.INSTANCE_NAME_TAKEN,
            'Já existe um banco com este nome na organização.',
          );
        }
        throw err;
      }
    });
  }

  /**
   * Remove o banco (deleted_at): some dos painéis, da config remota, da avaliação de regras e do
   * onboarding; a ingestão passa a descartar a telemetria dele. Séries já gravadas no
   * VictoriaMetrics ficam (retenção). Idempotente só no sentido de 404 na segunda vez.
   */
  async remove(
    actor: InstanceActor,
    instanceId: string,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<void> {
    if (!isUuid(instanceId)) throw instanceNotFound();
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query<{ name: string; engine: string; agent_id: string }>(
        `UPDATE database_instances SET deleted_at = now(), updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL RETURNING name, engine, agent_id`,
        [instanceId],
      );
      const row = rows[0];
      if (!row) throw instanceNotFound();
      // A foto de quem causa o bloqueio (T-123) traz usuário e programa do cliente: some já.
      await client.query(
        'DELETE FROM blocking_snapshots WHERE instance_id = $1 AND organization_id = $2',
        [instanceId, actor.orgId],
      );
      // O consentimento (D-25) sai junto e leva os textos das consultas (ON DELETE CASCADE).
      await client.query(
        'DELETE FROM query_text_consents WHERE instance_id = $1 AND organization_id = $2',
        [instanceId, actor.orgId],
      );
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'instance.removed',
        targetType: 'database_instance',
        targetId: instanceId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { name: row.name, engine: row.engine, agentId: row.agent_id },
      });
    });
  }

  /** Todos os bancos da organização (RLS), para a navegação até o dashboard (E10-03). */
  async listForOrg(orgId: string): Promise<DatabaseInstance[]> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<InstanceRow>(
        `SELECT ${COLUMNS} FROM database_instances
          WHERE deleted_at IS NULL ORDER BY name, id`,
      );
      return rows.map(toInstance);
    });
  }

  /** Um banco da organização; de outra organização (RLS) ou inexistente → 404. */
  async get(orgId: string, instanceId: string): Promise<DatabaseInstance> {
    const notFound = instanceNotFound;
    if (!isUuid(instanceId)) throw notFound();
    const found = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<InstanceRow>(
        `SELECT ${COLUMNS} FROM database_instances WHERE id = $1 AND deleted_at IS NULL`,
        [instanceId],
      );
      return rows[0];
    });
    if (!found) throw notFound();
    return toInstance(found);
  }

  async listForAgent(orgId: string, agentId: string): Promise<DatabaseInstance[]> {
    return withTenant(this.deps.pool, { orgId }, ({ client }) =>
      listInstancesOfAgent(client, agentId),
    );
  }
}
