import {
  type BlockingResponse,
  type BlockingSession,
  type BlockingSnapshot,
  ErrorCodes,
} from '@advisor/contracts';
import { AppError, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';

/**
 * Quem causa o bloqueio (T-123): a última foto por banco, sem histórico. Usuário e programa vêm do
 * servidor do cliente: nunca vão para log, métrica, rótulo ou prompt de IA.
 */
type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * Grava a foto de cada banco, dentro da transação da ingestão (contexto da organização do agente).
 * Uma foto mais antiga (lote atrasado no buffer) não substitui a mais nova. O banco é conferido de
 * novo, com trava: de outro agente ou removido enquanto o lote era processado → nada é gravado.
 */
export async function storeBlockingSnapshots(
  client: Queryable,
  agent: { agentId: string; orgId: string },
  snapshots: readonly BlockingSnapshot[],
): Promise<void> {
  for (const s of snapshots) {
    await client.query(
      `INSERT INTO blocking_snapshots (instance_id, organization_id, collected_at, sessions)
       SELECT d.id, d.organization_id, $4, $5::jsonb
         FROM database_instances d
        WHERE d.id = $1 AND d.agent_id = $2 AND d.organization_id = $3 AND d.deleted_at IS NULL
          FOR SHARE
       ON CONFLICT (instance_id) DO UPDATE
          SET collected_at = EXCLUDED.collected_at, sessions = EXCLUDED.sessions, received_at = now()
        WHERE blocking_snapshots.organization_id = $3
          AND blocking_snapshots.collected_at < EXCLUDED.collected_at`,
      [
        s.instanceRef,
        agent.agentId,
        agent.orgId,
        new Date(s.collectedAt),
        JSON.stringify(s.sessions),
      ],
    );
  }
}

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');

export class BlockingService {
  constructor(private readonly deps: { pool: pg.Pool }) {}

  /** A última foto do banco; de outra organização, removido ou inexistente → 404. */
  async latest(orgId: string, instanceId: string): Promise<BlockingResponse> {
    if (!isUuid(instanceId)) throw notFound();
    const { rows } = await withTenant(this.deps.pool, { orgId }, ({ client }) =>
      client.query<{ collected_at: Date | null; sessions: BlockingSession[] | null }>(
        `SELECT b.collected_at, b.sessions
           FROM database_instances d
           LEFT JOIN blocking_snapshots b
             ON b.instance_id = d.id AND b.organization_id = d.organization_id
          WHERE d.id = $1 AND d.organization_id = $2 AND d.deleted_at IS NULL`,
        [instanceId, orgId],
      ),
    );
    const row = rows[0];
    if (!row) throw notFound();
    return {
      snapshot:
        row.collected_at && row.sessions
          ? { collectedAt: row.collected_at.toISOString(), sessions: row.sessions }
          : null,
    };
  }
}
