import { recordAudit } from '@advisor/audit';
import {
  type CreateInstanceRequest,
  type DatabaseEngine,
  type DatabaseInstance,
  ErrorCodes,
  type InstanceEnvironment,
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

  /** O chamador garante que o agente existe e está ativo nesta organização (agents). */
  async create(
    actor: InstanceActor,
    agentId: string,
    input: CreateInstanceRequest,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<DatabaseInstance> {
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      // Trava a organização: duas criações simultâneas não passam juntas do limite.
      await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
      const { rows: used } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM database_instances WHERE deleted_at IS NULL',
      );
      await this.deps.entitlements.assertWithinLimit(
        actor.orgId,
        'instances.max',
        Number(used[0]!.n),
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
    const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');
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
