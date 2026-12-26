import { recordAudit } from '@advisor/audit';
import {
  type AgentInstanceConfig,
  type DatabaseEngine,
  type QueryTextConsent,
  type QueryTextProblem,
  type QueryTextSet,
  queryTextProblem,
} from '@advisor/contracts';
import type pg from 'pg';

/**
 * Consentimento do texto das consultas (D-25, T-176). Só nasce no servidor do cliente, pelo comando
 * `db query-text on`, com um id aleatório. A plataforma reconhece (`acceptedConsentId`) ou desliga
 * (`revokedConsentId`): não há caminho aqui, nem na API, que ligue.
 *
 * Todas as funções rodam numa transação já no contexto da organização (RLS).
 */
type Queryable = Pick<pg.PoolClient, 'query'>;

interface AgentRef {
  agentId: string;
  orgId: string;
}

interface ConsentRow {
  id: string;
  consent_id: string | null;
  enabled_at: Date | null;
  disabled_at: Date | null;
}

const consentsOfAgent = async (client: Queryable, agentId: string): Promise<ConsentRow[]> =>
  (
    await client.query<ConsentRow>(
      `SELECT d.id, c.consent_id, c.enabled_at, c.disabled_at
         FROM database_instances d
         LEFT JOIN query_text_consents c
           ON c.instance_id = d.id AND c.organization_id = d.organization_id
        WHERE d.agent_id = $1 AND d.deleted_at IS NULL`,
      [agentId],
    )
  ).rows;

/** O que a config remota diz de cada banco. Banco que nunca ligou fica fora. */
export async function queryTextConfigOfAgent(
  client: Queryable,
  agentId: string,
): Promise<Map<string, NonNullable<AgentInstanceConfig['queryText']>>> {
  const out = new Map<string, NonNullable<AgentInstanceConfig['queryText']>>();
  for (const r of await consentsOfAgent(client, agentId)) {
    if (!r.consent_id) continue;
    out.set(r.id, {
      acceptedConsentId: r.disabled_at ? null : r.consent_id,
      revokedConsentId: r.disabled_at ? r.consent_id : null,
    });
  }
  return out;
}

/**
 * Compara o que o agente declara no heartbeat com o que a plataforma conhece.
 * - Id novo e mais recente: liga, apaga textos do consentimento anterior e audita.
 * - Banco ligado aqui e ausente na lista: foi desligado no servidor; apaga os textos e audita.
 * - Id já desligado pelo app, ou mais antigo que o último: ignorado (só um comando novo religa).
 * `reported` ausente (agente antigo) não muda nada.
 */
export async function syncQueryTextConsents(
  client: Queryable,
  agent: AgentRef,
  reported: readonly QueryTextConsent[] | undefined,
  now: Date,
): Promise<void> {
  if (!reported) return;
  const byInstance = new Map(reported.map((c) => [c.instanceRef.toLowerCase(), c]));
  for (const row of await consentsOfAgent(client, agent.agentId)) {
    const c = byInstance.get(row.id);
    if (!c) {
      if (row.consent_id && !row.disabled_at) {
        await turnOff(client, agent.orgId, row.id, { type: 'agent', id: agent.agentId }, now);
      }
      continue;
    }
    // Relógio adiantado no servidor não pode travar o próximo consentimento.
    const enabledAt = new Date(Math.min(Date.parse(c.enabledAt), now.getTime()));
    if (c.consentId.toLowerCase() === row.consent_id) continue;
    if (row.enabled_at && enabledAt <= row.enabled_at) continue;
    const { rows } = await client.query(
      `INSERT INTO query_text_consents (instance_id, organization_id, consent_id, enabled_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (instance_id) DO UPDATE
          SET consent_id = EXCLUDED.consent_id, enabled_at = EXCLUDED.enabled_at, disabled_at = NULL
        WHERE query_text_consents.organization_id = $2
          AND query_text_consents.enabled_at < EXCLUDED.enabled_at
       RETURNING instance_id`,
      [row.id, agent.orgId, c.consentId, enabledAt],
    );
    if (!rows.length) continue;
    await deleteQueryTexts(client, agent.orgId, row.id);
    await recordAudit(client, {
      organizationId: agent.orgId,
      actorType: 'agent',
      actorId: agent.agentId,
      action: 'instance.query_text_enabled',
      targetType: 'database_instance',
      targetId: row.id,
      metadata: { consentId: c.consentId },
    });
  }
}

const deleteQueryTexts = (client: Queryable, orgId: string, instanceId: string) =>
  client.query('DELETE FROM query_texts WHERE instance_id = $1 AND organization_id = $2', [
    instanceId,
    orgId,
  ]);

/** Teto de textos guardados por banco monitorado: barra um agente adulterado, não um uso normal. */
export const MAX_STORED_QUERY_TEXTS = 5000;

export interface StoredQueryTexts {
  stored: number;
  /** Textos em que a conferência achou problema, por motivo. O motivo nunca traz trecho do texto. */
  refused: Partial<Record<QueryTextProblem, number>>;
}

/**
 * Grava os textos de um banco (T-179), só se o consentimento do lote for o que está em vigor e o
 * banco for deste agente. A trava na linha do consentimento faz o desligamento simultâneo esperar e
 * apagar o que entrou aqui. Texto recusado pela conferência vira `null`: a tela diz que não veio.
 * Devolve null quando o lote inteiro foi ignorado por falta de consentimento.
 */
export async function storeQueryTexts(
  client: Queryable,
  agent: AgentRef,
  engine: DatabaseEngine,
  set: QueryTextSet,
  now: Date,
): Promise<StoredQueryTexts | null> {
  const { rows: consent } = await client.query(
    `SELECT c.instance_id
       FROM query_text_consents c
       JOIN database_instances d ON d.id = c.instance_id AND d.organization_id = c.organization_id
      WHERE c.instance_id = $1 AND c.organization_id = $2 AND c.consent_id = $3
        AND c.disabled_at IS NULL AND d.agent_id = $4 AND d.deleted_at IS NULL
        FOR SHARE OF c`,
    [set.instanceRef, agent.orgId, set.consentId, agent.agentId],
  );
  if (!consent.length) return null;

  const refused: StoredQueryTexts['refused'] = {};
  const texts = new Map<string, { database: string; queryId: string; text: string | null }>();
  for (const t of set.texts) {
    if (/\p{Cc}/u.test(t.database)) continue;
    const problem = t.text === null ? null : queryTextProblem(engine, t.text);
    if (problem) refused[problem] = (refused[problem] ?? 0) + 1;
    texts.set(JSON.stringify([t.database, t.queryId]), problem ? { ...t, text: null } : t);
  }
  const list = [...texts.values()];
  const { rowCount } = await client.query(
    `INSERT INTO query_texts (instance_id, organization_id, database_name, query_id, sql_text,
                              received_at, last_seen_at)
     SELECT $1::uuid, $2::uuid, x.database_name, x.query_id, x.sql_text, $6::timestamptz, $6::timestamptz
       FROM unnest($3::text[], $4::text[], $5::text[]) AS x (database_name, query_id, sql_text)
      WHERE (SELECT count(*) FROM query_texts WHERE instance_id = $1) < $7
     ON CONFLICT (instance_id, database_name, query_id) DO UPDATE
        SET sql_text = EXCLUDED.sql_text, received_at = EXCLUDED.received_at,
            last_seen_at = EXCLUDED.last_seen_at
      WHERE query_texts.organization_id = $2`,
    [
      set.instanceRef,
      agent.orgId,
      list.map((t) => t.database),
      list.map((t) => t.queryId),
      list.map((t) => t.text),
      now,
      MAX_STORED_QUERY_TEXTS,
    ],
  );
  return { stored: rowCount ?? 0, refused };
}

/**
 * A consulta voltou a aparecer nas estatísticas: o prazo de guarda recomeça. No máximo uma escrita
 * por dia e por texto. O nome do banco vem do rótulo da métrica, cortado em 128 caracteres.
 */
export async function touchQueryTexts(
  client: Queryable,
  orgId: string,
  instanceId: string,
  seen: readonly { database: string; queryId: string }[],
  now: Date,
): Promise<void> {
  if (!seen.length) return;
  await client.query(
    `UPDATE query_texts t SET last_seen_at = $5
       FROM (SELECT DISTINCT * FROM unnest($3::text[], $4::text[]) AS u (database_name, query_id)) s
      WHERE t.instance_id = $1 AND t.organization_id = $2 AND t.query_id = s.query_id
        AND left(t.database_name, 128) = s.database_name
        AND t.last_seen_at < $5::timestamptz - interval '1 day'`,
    [instanceId, orgId, seen.map((s) => s.database), seen.map((s) => s.queryId), now],
  );
}

/**
 * Desliga e apaga os textos guardados, na mesma transação. false = já estava desligado (os textos
 * são apagados mesmo assim). A trava na linha faz uma gravação simultânea esperar e ser recusada.
 */
export async function turnOff(
  client: Queryable,
  orgId: string,
  instanceId: string,
  by: { type: 'user' | 'agent'; id: string; requestId?: string; ip?: string },
  now: Date,
): Promise<boolean> {
  const { rows } = await client.query(
    `UPDATE query_text_consents SET disabled_at = $3
      WHERE instance_id = $1 AND organization_id = $2 AND disabled_at IS NULL
      RETURNING instance_id`,
    [instanceId, orgId, now],
  );
  const { rowCount } = await deleteQueryTexts(client, orgId, instanceId);
  if (!rows.length) return false;
  await recordAudit(client, {
    organizationId: orgId,
    actorType: by.type,
    actorId: by.id,
    action: 'instance.query_text_disabled',
    targetType: 'database_instance',
    targetId: instanceId,
    requestId: by.requestId ?? null,
    ip: by.ip ?? null,
    metadata: { deletedTexts: rowCount ?? 0 },
  });
  return true;
}
