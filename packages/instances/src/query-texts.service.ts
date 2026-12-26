import { ErrorCodes, type QueryTextsResponse } from '@advisor/contracts';
import { AppError, type Clock, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import { turnOff } from './query-text-consent';

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');

/** Situação e leitura do texto das consultas (D-25, T-179). Os textos só saem por aqui. */
export class QueryTextsService {
  constructor(private readonly deps: { pool: pg.Pool; clock: Clock }) {}

  /** Situação do banco e os textos das consultas pedidas; de outra organização → 404. */
  async get(
    orgId: string,
    instanceId: string,
    queryIds: readonly string[],
  ): Promise<QueryTextsResponse> {
    if (!isUuid(instanceId)) throw notFound();
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{ enabled_at: Date | null; disabled_at: Date | null }>(
        `SELECT c.enabled_at, c.disabled_at
           FROM database_instances d
           LEFT JOIN query_text_consents c
             ON c.instance_id = d.id AND c.organization_id = d.organization_id
          WHERE d.id = $1 AND d.organization_id = $2 AND d.deleted_at IS NULL`,
        [instanceId, orgId],
      );
      const row = rows[0];
      if (!row) throw notFound();
      const enabled = row.enabled_at !== null && row.disabled_at === null;
      const { rows: texts } =
        enabled && queryIds.length
          ? await client.query<{
              database_name: string;
              query_id: string;
              sql_text: string | null;
              received_at: Date;
            }>(
              `SELECT database_name, query_id, sql_text, received_at
                 FROM query_texts
                WHERE instance_id = $1 AND organization_id = $2 AND query_id = ANY($3::text[])
                ORDER BY database_name, query_id LIMIT 1000`,
              [instanceId, orgId, queryIds],
            )
          : { rows: [] };
      return {
        enabled,
        enabledAt: row.enabled_at?.toISOString() ?? null,
        disabledAt: row.disabled_at?.toISOString() ?? null,
        items: texts.map((t) => ({
          database: t.database_name,
          queryId: t.query_id,
          text: t.sql_text,
          receivedAt: t.received_at.toISOString(),
        })),
      };
    });
  }

  /** Desliga e apaga os textos guardados, com auditoria. Já desligado: não faz nada. */
  async disable(
    actor: { orgId: string; userId: string },
    instanceId: string,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<void> {
    if (!isUuid(instanceId)) throw notFound();
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query(
        `SELECT id FROM database_instances
          WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [instanceId, actor.orgId],
      );
      if (!rows.length) throw notFound();
      await turnOff(
        client,
        actor.orgId,
        instanceId,
        { type: 'user', id: actor.userId, ...meta },
        this.deps.clock.now(),
      );
    });
  }
}
