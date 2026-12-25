import { newId } from '@advisor/core';
import type pg from 'pg';
import type { LifecycleAction, UnresolvedFinding } from './lifecycle';
import type { Evidence, EvidenceInput, Finding, RuleId, Severity } from './types';

/**
 * Persistência dos achados (migration 0005). Todas as funções rodam numa transação que já está
 * no contexto da organização (`withTenant`): o RLS garante o tenant, o código garante o banco.
 */
export type Queryable = Pick<pg.PoolClient, 'query'>;

export interface EvaluationScope {
  readonly orgId: string;
  readonly instanceId: string;
  readonly ruleSetVersion: number;
  readonly windowEnd: number;
}

interface UnresolvedRow {
  id: string;
  dedup_key: string;
  rule_id: RuleId;
  severity: Severity;
  status: UnresolvedFinding['status'];
  last_seen_at: Date;
}

export async function loadUnresolved(
  client: Queryable,
  instanceId: string,
): Promise<UnresolvedFinding[]> {
  const { rows } = await client.query<UnresolvedRow>(
    `SELECT id, dedup_key, rule_id, severity, status, last_seen_at
       FROM findings WHERE instance_id = $1 AND status <> 'RESOLVED'`,
    [instanceId],
  );
  return rows.map((r) => ({
    id: r.id,
    dedupKey: r.dedup_key,
    ruleId: r.rule_id,
    severity: r.severity,
    status: r.status,
    lastSeenAt: r.last_seen_at.getTime(),
  }));
}

/** Serializa as avaliações de um mesmo banco (jobs de janelas diferentes em paralelo). */
export async function lockInstanceForEvaluation(client: Queryable, instanceId: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('diagnostics:' || $1))", [instanceId]);
}

async function insertEvidence(
  client: Queryable,
  orgId: string,
  findingId: string,
  role: 'detected' | 'escalated' | 'resolved',
  window: { start: number; end: number },
  evidence: readonly (Evidence | (EvidenceInput & { ref: string }))[],
): Promise<void> {
  for (const e of evidence) {
    await client.query(
      `INSERT INTO finding_evidences
         (id, organization_id, finding_id, role, window_start, window_end, ref, kind, description,
          metric, labels, points, evidence_values, truncated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (finding_id, role, window_end, ref) DO NOTHING`,
      [
        newId(),
        orgId,
        findingId,
        role,
        new Date(window.start),
        new Date(window.end),
        e.ref,
        e.kind,
        e.description,
        e.metric ?? null,
        e.labels ? JSON.stringify(e.labels) : null,
        e.points ? JSON.stringify(e.points) : null,
        e.values ? JSON.stringify(e.values) : null,
        'truncated' in e ? Boolean(e.truncated) : false,
      ],
    );
  }
}

/**
 * Outbox dos avisos (E14, migration 0012): grava na mesma transação do achado. Quem recebe, o
 * agrupamento e o envio são do worker (packages/notifications).
 */
async function recordAlertEvent(
  client: Queryable,
  orgId: string,
  findingId: string,
  kind: 'opened' | 'escalated' | 'resolved',
  severity: Severity,
): Promise<void> {
  await client.query(
    `INSERT INTO alert_events (id, organization_id, finding_id, kind, severity)
     VALUES ($1, $2, $3, $4, $5)`,
    [newId(), orgId, findingId, kind, severity],
  );
}

async function openFinding(
  client: Queryable,
  scope: EvaluationScope,
  f: Finding,
): Promise<boolean> {
  const id = newId();
  const seen = new Date(f.window.end);
  const { rows } = await client.query(
    `INSERT INTO findings
       (id, organization_id, instance_id, rule_id, rule_version, rule_set_version, dedup_key, subject,
        severity, dimension, status, title, summary, recommendation, params, first_seen_at,
        last_seen_at, occurrences)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'NEW', $11, $12, $13, $14, $15, $15, 1)
     ON CONFLICT (organization_id, dedup_key) WHERE status <> 'RESOLVED' DO NOTHING
     RETURNING id`,
    [
      id,
      scope.orgId,
      scope.instanceId,
      f.ruleId,
      f.ruleVersion,
      scope.ruleSetVersion,
      f.dedupKey,
      f.subject,
      f.severity,
      f.dimension,
      f.title,
      f.summary,
      f.recommendation,
      JSON.stringify(f.params),
      seen,
    ],
  );
  if (!rows.length) return false;
  await insertEvidence(client, scope.orgId, id, 'detected', f.window, f.evidence);
  await recordAlertEvent(client, scope.orgId, id, 'opened', f.severity);
  return true;
}

export interface ApplyResult {
  opened: number;
  updated: number;
  resolved: number;
}

export async function applyLifecycle(
  client: Queryable,
  scope: EvaluationScope,
  actions: readonly LifecycleAction[],
): Promise<ApplyResult> {
  const out: ApplyResult = { opened: 0, updated: 0, resolved: 0 };
  for (const a of actions) {
    if (a.type === 'open') {
      if (await openFinding(client, scope, a.finding)) out.opened += 1;
    } else if (a.type === 'touch') {
      const f = a.finding;
      await client.query(
        `UPDATE findings
            SET last_seen_at = $2, occurrences = occurrences + 1, severity = $3,
                status_changed_at = CASE WHEN status <> $4 THEN now() ELSE status_changed_at END,
                status = $4, summary = $5, recommendation = $6, params = $7, rule_version = $8,
                rule_set_version = $9, updated_at = now()
          WHERE id = $1 AND status <> 'RESOLVED'`,
        [
          a.id,
          new Date(f.window.end),
          a.severity,
          a.status,
          f.summary,
          f.recommendation,
          JSON.stringify(f.params),
          f.ruleVersion,
          scope.ruleSetVersion,
        ],
      );
      if (a.escalated) {
        await insertEvidence(client, scope.orgId, a.id, 'escalated', f.window, f.evidence);
        await recordAlertEvent(client, scope.orgId, a.id, 'escalated', a.severity);
      }
      out.updated += 1;
    } else {
      const { rows: closed } = await client.query<{ severity: Severity }>(
        `UPDATE findings
            SET status = 'RESOLVED', resolved_at = $2, status_changed_at = now(),
                status_changed_by = NULL, updated_at = now()
          WHERE id = $1 AND status <> 'RESOLVED'
          RETURNING severity`,
        [a.id, new Date(a.window.end)],
      );
      if (closed[0]) {
        await recordAlertEvent(client, scope.orgId, a.id, 'resolved', closed[0].severity);
        await insertEvidence(client, scope.orgId, a.id, 'resolved', a.window, [
          {
            ref: 'E1',
            kind: 'resolution',
            description: `A regra ${a.ruleId} (v${a.ruleVersion}) avaliou a janela com dados e não encontrou o problema: ${a.reason}.`,
            values: { ruleId: a.ruleId, ruleVersion: a.ruleVersion, reason: a.reason },
          },
        ]);
        out.resolved += 1;
      }
    }
  }
  return out;
}
