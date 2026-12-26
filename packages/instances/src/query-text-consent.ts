import { recordAudit } from '@advisor/audit';
import type { AgentInstanceConfig, QueryTextConsent } from '@advisor/contracts';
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
