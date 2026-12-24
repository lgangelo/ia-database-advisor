import { recordAudit } from '@advisor/audit';
import {
  ErrorCodes,
  type FindingDetail,
  type FindingEvidence,
  type FindingSeverity,
  type FindingsCounts,
  type FindingStatus,
  type FindingSummary,
  type ListFindingsQuery,
  type UpdateFindingStatusRequest,
} from '@advisor/contracts';
import { AppError, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';

interface FindingRow {
  id: string;
  instance_id: string;
  instance_name: string;
  engine: FindingSummary['engine'];
  rule_id: string;
  rule_version: number;
  rule_set_version: number;
  title: string;
  summary: string;
  recommendation: string;
  subject: string;
  severity: FindingSeverity;
  dimension: FindingSummary['dimension'];
  status: FindingStatus;
  params: FindingDetail['params'];
  first_seen_at: Date;
  last_seen_at: Date;
  occurrences: number;
  resolved_at: Date | null;
  status_changed_at: Date;
}

interface EvidenceRow {
  ref: string;
  role: FindingEvidence['role'];
  kind: FindingEvidence['kind'];
  description: string;
  metric: string | null;
  labels: Record<string, string> | null;
  points: { t: number; v: number }[] | null;
  evidence_values: FindingEvidence['values'];
  truncated: boolean;
  window_start: Date;
  window_end: Date;
}

const SELECT = `SELECT f.id, f.instance_id, d.name AS instance_name, d.engine, f.rule_id, f.rule_version,
       f.rule_set_version, f.title, f.summary, f.recommendation, f.subject, f.severity, f.dimension,
       f.status, f.params, f.first_seen_at, f.last_seen_at, f.occurrences, f.resolved_at,
       f.status_changed_at
  FROM findings f
  JOIN database_instances d ON d.id = f.instance_id AND d.organization_id = f.organization_id
 WHERE f.organization_id = $1 AND d.deleted_at IS NULL`;
/** Banco removido (deleted_at) some de listas e contagens; os achados ficam guardados. */
const NOT_REMOVED = `NOT EXISTS (SELECT 1 FROM database_instances r
  WHERE r.id = findings.instance_id AND r.organization_id = findings.organization_id
    AND r.deleted_at IS NOT NULL)`;
// Defesa em profundidade: toda consulta filtra organization_id ($1) explicitamente, além do RLS.

/** Gravidade primeiro, depois o mais recente. */
const ORDER = `ORDER BY CASE f.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2
  WHEN 'LOW' THEN 3 ELSE 4 END, f.last_seen_at DESC, f.id`;

function toSummary(r: FindingRow): FindingSummary {
  return {
    id: r.id,
    instanceId: r.instance_id,
    instanceName: r.instance_name,
    engine: r.engine,
    ruleId: r.rule_id,
    ruleVersion: r.rule_version,
    title: r.title,
    summary: r.summary,
    subject: r.subject,
    severity: r.severity,
    dimension: r.dimension,
    status: r.status,
    firstSeenAt: r.first_seen_at.toISOString(),
    lastSeenAt: r.last_seen_at.toISOString(),
    occurrences: r.occurrences,
    resolvedAt: r.resolved_at?.toISOString() ?? null,
  };
}

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Achado não encontrado.');

/** Transições manuais permitidas (a resolução é só automática). */
const MANUAL: Record<UpdateFindingStatusRequest['status'], readonly FindingStatus[]> = {
  ACKNOWLEDGED: ['NEW', 'OPEN', 'SUPPRESSED'],
  SUPPRESSED: ['NEW', 'OPEN', 'ACKNOWLEDGED'],
  OPEN: ['ACKNOWLEDGED', 'SUPPRESSED'],
};

export interface FindingActor {
  orgId: string;
  userId: string;
}

/** Leitura e status manual dos achados para a API (`/api/v1/orgs/:orgId/findings`). */
export interface InstanceFindingsCounts {
  open: number;
  bySeverity: FindingsCounts['bySeverity'];
}

export function emptySeverityCounts(): FindingsCounts['bySeverity'] {
  return { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
}

export class FindingsService {
  constructor(private readonly deps: { pool: pg.Pool }) {}

  async list(
    orgId: string,
    q: ListFindingsQuery,
  ): Promise<{ items: FindingSummary[]; total: number }> {
    const where: string[] = ['f.organization_id = $1', NOT_REMOVED.replaceAll('findings.', 'f.')];
    const params: unknown[] = [orgId];
    if (q.state === 'open') where.push(`f.status <> 'RESOLVED'`);
    if (q.state === 'resolved') where.push(`f.status = 'RESOLVED'`);
    if (q.instanceId) {
      params.push(q.instanceId);
      where.push(`f.instance_id = $${params.length}`);
    }
    if (q.severity) {
      params.push(q.severity);
      where.push(`f.severity = $${params.length}`);
    }
    const filter = `WHERE ${where.join(' AND ')}`;
    const extra = where
      .slice(1)
      .map((w) => ` AND ${w}`)
      .join('');
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows: total } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM findings f ${filter}`,
        params,
      );
      const { rows } = await client.query<FindingRow>(
        `${SELECT}${extra} ${ORDER} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, q.limit, q.offset],
      );
      return { items: rows.map(toSummary), total: Number(total[0]!.n) };
    });
  }

  async get(orgId: string, findingId: string): Promise<FindingDetail> {
    if (!isUuid(findingId)) throw notFound();
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<FindingRow>(`${SELECT} AND f.id = $2`, [
        orgId,
        findingId,
      ]);
      const row = rows[0];
      if (!row) throw notFound();
      const { rows: ev } = await client.query<EvidenceRow>(
        `SELECT ref, role, kind, description, metric, labels, points, evidence_values, truncated,
                window_start, window_end
           FROM finding_evidences WHERE finding_id = $1 AND organization_id = $2
          ORDER BY window_end, CASE role WHEN 'detected' THEN 0 WHEN 'escalated' THEN 1 ELSE 2 END,
                   length(ref), ref`,
        [findingId, orgId],
      );
      return {
        ...toSummary(row),
        recommendation: row.recommendation,
        ruleSetVersion: row.rule_set_version,
        params: row.params,
        statusChangedAt: row.status_changed_at.toISOString(),
        evidence: ev.map((e) => ({
          ref: e.ref,
          role: e.role,
          kind: e.kind,
          description: e.description,
          metric: e.metric,
          labels: e.labels,
          points: e.points,
          values: e.evidence_values,
          truncated: e.truncated,
          windowStart: e.window_start.toISOString(),
          windowEnd: e.window_end.toISOString(),
        })),
      };
    });
  }

  /** Achados não resolvidos por banco e severidade (painel global, E10-04). */
  async countsByInstance(orgId: string): Promise<Map<string, InstanceFindingsCounts>> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{
        instance_id: string;
        severity: FindingSeverity;
        n: string;
      }>(
        `SELECT instance_id, severity, count(*) AS n FROM findings
          WHERE organization_id = $1 AND status <> 'RESOLVED' AND ${NOT_REMOVED}
          GROUP BY instance_id, severity`,
        [orgId],
      );
      const out = new Map<string, InstanceFindingsCounts>();
      for (const r of rows) {
        const c = out.get(r.instance_id) ?? { open: 0, bySeverity: emptySeverityCounts() };
        c.bySeverity[r.severity] = Number(r.n);
        c.open += Number(r.n);
        out.set(r.instance_id, c);
      }
      return out;
    });
  }

  async counts(orgId: string): Promise<FindingsCounts> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{ severity: FindingSeverity; n: string }>(
        `SELECT severity, count(*) AS n FROM findings
          WHERE organization_id = $1 AND status <> 'RESOLVED' AND ${NOT_REMOVED}
          GROUP BY severity`,
        [orgId],
      );
      const { rows: last } = await client.query<{ at: Date | null }>(
        `SELECT max(last_seen_at) AS at FROM findings WHERE organization_id = $1 AND ${NOT_REMOVED}`,
        [orgId],
      );
      const bySeverity: FindingsCounts['bySeverity'] = {
        CRITICAL: 0,
        HIGH: 0,
        MEDIUM: 0,
        LOW: 0,
        INFO: 0,
      };
      for (const r of rows) bySeverity[r.severity] = Number(r.n);
      return {
        open: Object.values(bySeverity).reduce((a, b) => a + b, 0),
        bySeverity,
        lastSeenAt: last[0]?.at?.toISOString() ?? null,
      };
    });
  }

  async updateStatus(
    actor: FindingActor,
    findingId: string,
    body: UpdateFindingStatusRequest,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<FindingSummary> {
    if (!isUuid(findingId)) throw notFound();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query<FindingRow>(`${SELECT} AND f.id = $2 FOR UPDATE OF f`, [
        actor.orgId,
        findingId,
      ]);
      const row = rows[0];
      if (!row) throw notFound();
      if (row.status === body.status) return toSummary(row);
      if (!MANUAL[body.status].includes(row.status)) {
        throw new AppError(
          'conflict',
          ErrorCodes.FINDING_STATUS_INVALID,
          row.status === 'RESOLVED'
            ? 'Achado resolvido não muda de status; se o problema voltar, um novo achado é aberto.'
            : `Não é possível passar de ${row.status} para ${body.status}.`,
        );
      }
      await client.query(
        `UPDATE findings SET status = $2, status_changed_at = now(), status_changed_by = $3,
                updated_at = now()
          WHERE id = $1 AND organization_id = $4`,
        [findingId, body.status, actor.userId, actor.orgId],
      );
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'finding.status_changed',
        targetType: 'finding',
        targetId: findingId,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: { ruleId: row.rule_id, from: row.status, to: body.status },
      });
      return toSummary({ ...row, status: body.status });
    });
  }
}
