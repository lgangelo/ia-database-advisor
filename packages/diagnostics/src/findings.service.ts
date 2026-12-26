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
  REPORT_MAX_EVIDENCE,
  REPORT_MAX_FINDINGS,
  SERVER_RULES,
  type ReportFinding,
  type UpdateFindingStatusRequest,
} from '@advisor/contracts';
import { AppError, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import type { MonthProblems, OpenProblem } from './monthly/build';
import type { ReportFindings } from './report/build';

interface FindingRow {
  id: string;
  instance_id: string;
  instance_name: string;
  agent_id: string;
  agent_name: string;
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
  maintenance_until: Date | null;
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

/** Problema da máquina fica gravado num banco, mas a janela desse banco não vale para ele (T-158). */
const SERVER_RULE = `f.rule_id IN (${SERVER_RULES.map((r) => `'${r}'`).join(', ')})`;

const SELECT = `SELECT f.id, f.instance_id, d.name AS instance_name, d.engine,
       a.id AS agent_id, a.name AS agent_name, f.rule_id, f.rule_version,
       f.rule_set_version, f.title, f.summary, f.recommendation, f.subject, f.severity, f.dimension,
       f.status, f.params, f.first_seen_at, f.last_seen_at, f.occurrences, f.resolved_at,
       f.status_changed_at,
       CASE WHEN f.status <> 'RESOLVED' THEN finding_maintenance_until(
         f.organization_id, f.instance_id, a.id, ${SERVER_RULE}, now()) END AS maintenance_until
  FROM findings f
  JOIN database_instances d ON d.id = f.instance_id AND d.organization_id = f.organization_id
  JOIN agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
 WHERE f.organization_id = $1 AND d.deleted_at IS NULL`;
/**
 * Banco removido (deleted_at) some de listas e contagens; os achados ficam guardados. Com o agente
 * revogado ninguém mais avalia o banco: os achados abertos dele também somem, o histórico fica.
 * As listas são montadas uma vez por consulta, não uma vez por achado (T-133); $1 é a organização.
 */
const NOT_REMOVED = `findings.instance_id <> ALL (ARRAY(SELECT r.id FROM database_instances r
    WHERE r.organization_id = $1 AND r.deleted_at IS NOT NULL))
  AND (findings.status = 'RESOLVED' OR findings.instance_id <> ALL (ARRAY(
    SELECT r.id FROM database_instances r
      JOIN agents a ON a.id = r.agent_id AND a.organization_id = r.organization_id
     WHERE r.organization_id = $1 AND a.revoked_at IS NOT NULL)))`;
// Defesa em profundidade: toda consulta filtra organization_id ($1) explicitamente, além do RLS.

/**
 * Problema do servidor fica gravado no banco que responde por ele (T-148), mas é de todos os
 * bancos do mesmo agente. $1 é a organização; os valores vêm do código, não do usuário.
 */
const ofInstance = (n: number) => `(f.instance_id = $${n} OR (${SERVER_RULE} AND f.instance_id IN (
    SELECT s.id FROM database_instances s
      JOIN database_instances me ON me.agent_id = s.agent_id AND me.organization_id = s.organization_id
     WHERE me.organization_id = $1 AND me.id = $${n} AND s.deleted_at IS NULL)))`;

/** Gravidade primeiro, depois o mais recente. */
const ORDER = `ORDER BY CASE f.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2
  WHEN 'LOW' THEN 3 ELSE 4 END, f.last_seen_at DESC, f.id`;

function toSummary(r: FindingRow): FindingSummary {
  return {
    id: r.id,
    instanceId: r.instance_id,
    instanceName: r.instance_name,
    ...(SERVER_RULES.includes(r.rule_id) && {
      server: { agentId: r.agent_id, name: r.agent_name },
    }),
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
    ...(r.maintenance_until && { maintenanceUntil: r.maintenance_until.toISOString() }),
  };
}

const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Problema não encontrado.');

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
      where.push(ofInstance(params.length));
    }
    if (q.agentId) {
      params.push(q.agentId);
      where.push(`${SERVER_RULE} AND f.instance_id IN (SELECT s.id FROM database_instances s
        WHERE s.organization_id = $1 AND s.agent_id = $${params.length})`);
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
      // Só membro ativo: o nome de quem saiu da organização não aparece mais.
      const { rows: by } = await client.query<{ name: string }>(
        `SELECT left(u.name, 80) AS name
           FROM findings f
           JOIN memberships m ON m.user_id = f.status_changed_by
                AND m.organization_id = f.organization_id AND m.status = 'active'
           JOIN users u ON u.id = m.user_id
          WHERE f.id = $1 AND f.organization_id = $2`,
        [findingId, orgId],
      );
      return {
        ...toSummary(row),
        recommendation: row.recommendation,
        ruleSetVersion: row.rule_set_version,
        params: row.params,
        statusChangedAt: row.status_changed_at.toISOString(),
        statusChangedBy: by[0]?.name ?? null,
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

  /**
   * Achados que estiveram abertos em algum momento desde `sinceMs` (painel de gestão, T-132). O teto
   * protege a memória; os mais recentes vêm primeiro.
   */
  async history(orgId: string, sinceMs: number): Promise<FindingSummary[]> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<FindingRow>(
        `${SELECT} AND ${NOT_REMOVED.replaceAll('findings.', 'f.')}
           AND (f.resolved_at IS NULL OR f.resolved_at >= $2)
         ORDER BY f.first_seen_at DESC LIMIT 5000`,
        [orgId, new Date(sinceMs)],
      );
      return rows.map(toSummary);
    });
  }

  /**
   * Contas do resumo mensal (T-168), de `fromMs` até antes de `toMs`. Tudo pelas datas gravadas:
   * fechar o mês dias depois dá o mesmo número. Mesmo recorte do painel Gestão (média ou maior, sem
   * os silenciados).
   */
  async monthProblems(orgId: string, fromMs: number, toMs: number): Promise<MonthProblems> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{
        opened: number;
        resolved: number;
        open_at_end: number;
        suppressed: number;
        mean_ms: number | null;
      }>(
        `SELECT count(*) FILTER (WHERE shown AND first_seen_at >= $2)::int AS opened,
                count(*) FILTER (WHERE shown AND resolved_at < $3)::int AS resolved,
                count(*) FILTER (WHERE shown AND still_open)::int AS open_at_end,
                count(*) FILTER (WHERE NOT shown AND still_open)::int AS suppressed,
                (extract(epoch FROM avg(resolved_at - first_seen_at)
                   FILTER (WHERE shown AND resolved_at < $3)) * 1000)::float8 AS mean_ms
           FROM (SELECT f.first_seen_at, f.resolved_at, f.status <> 'SUPPRESSED' AS shown,
                        (f.resolved_at IS NULL OR f.resolved_at >= $3) AS still_open
                   FROM findings f
                  WHERE f.organization_id = $1 AND f.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
                    AND f.first_seen_at < $3 AND (f.resolved_at IS NULL OR f.resolved_at >= $2)
                    AND ${NOT_REMOVED.replaceAll('findings.', 'f.')}) x`,
        [orgId, new Date(fromMs), new Date(toMs)],
      );
      const r = rows[0]!;
      return {
        opened: r.opened,
        resolved: r.resolved,
        openAtEnd: r.open_at_end,
        meanResolveMs: r.mean_ms,
        suppressed: r.suppressed,
      };
    });
  }

  /** O que estava aberto em `atMs`, do mais grave ao mais antigo (resumo mensal, T-168). */
  async openAt(orgId: string, atMs: number): Promise<OpenProblem[]> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<FindingRow>(
        `${SELECT} AND f.severity IN ('CRITICAL', 'HIGH', 'MEDIUM') AND f.status <> 'SUPPRESSED'
            AND f.first_seen_at < $2 AND (f.resolved_at IS NULL OR f.resolved_at >= $2)
            AND ${NOT_REMOVED.replaceAll('findings.', 'f.')}
          ORDER BY CASE f.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 ELSE 2 END,
                   f.first_seen_at, f.id
          LIMIT 5000`,
        [orgId, new Date(atMs)],
      );
      return rows.map((r) => ({
        id: r.id,
        ruleId: r.rule_id,
        title: r.title,
        summary: r.summary,
        subject: r.subject,
        recommendation: r.recommendation,
        severity: r.severity,
        where: SERVER_RULES.includes(r.rule_id) ? `servidor ${r.agent_name}` : r.instance_name,
        firstSeenAt: r.first_seen_at.toISOString(),
        acknowledged: r.status === 'ACKNOWLEDGED',
      }));
    });
  }

  /**
   * Achados não resolvidos por banco e severidade (painel global, E10-04). Os do servidor ficam
   * de fora: `countsByServer`.
   */
  async countsByInstance(orgId: string): Promise<Map<string, InstanceFindingsCounts>> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{
        instance_id: string;
        severity: FindingSeverity;
        n: string;
      }>(
        `SELECT instance_id, severity, count(*) AS n FROM findings
          WHERE organization_id = $1 AND status <> 'RESOLVED' AND ${NOT_REMOVED}
            AND NOT ${SERVER_RULE.replace('f.', '')}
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

  /** Problemas não resolvidos de cada servidor, por agente (T-148). */
  async countsByServer(orgId: string): Promise<Map<string, InstanceFindingsCounts>> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{
        agent_id: string;
        severity: FindingSeverity;
        n: string;
      }>(
        `SELECT d.agent_id, f.severity, count(*) AS n FROM findings f
           JOIN database_instances d ON d.id = f.instance_id AND d.organization_id = f.organization_id
          WHERE f.organization_id = $1 AND f.status <> 'RESOLVED'
            AND ${NOT_REMOVED.replaceAll('findings.', 'f.')} AND ${SERVER_RULE}
          GROUP BY d.agent_id, f.severity`,
        [orgId],
      );
      const out = new Map<string, InstanceFindingsCounts>();
      for (const r of rows) {
        const c = out.get(r.agent_id) ?? { open: 0, bySeverity: emptySeverityCounts() };
        c.bySeverity[r.severity] = Number(r.n);
        c.open += Number(r.n);
        out.set(r.agent_id, c);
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
        // O mais recente de cada situação sai direto do índice; max() leria o histórico inteiro.
        `SELECT max(l.last_seen_at) AS at
           FROM unnest(ARRAY['NEW', 'OPEN', 'ACKNOWLEDGED', 'SUPPRESSED', 'RESOLVED']) s(status)
          CROSS JOIN LATERAL (
            SELECT findings.last_seen_at FROM findings
             WHERE findings.organization_id = $1 AND findings.status = s.status AND ${NOT_REMOVED}
             ORDER BY findings.last_seen_at DESC LIMIT 1) l`,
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

  /**
   * Achados de um banco para o laudo técnico (T-114): os não resolvidos e os resolvidos desde
   * `sinceMs`, com as evidências mais recentes sem os pontos. Lista no máximo
   * `REPORT_MAX_FINDINGS` (não resolvidos primeiro); os totais por grupo vêm sempre inteiros.
   */
  async forReport(orgId: string, instanceId: string, sinceMs: number): Promise<ReportFindings> {
    const empty: ReportFindings = {
      open: [],
      acknowledged: [],
      suppressed: [],
      resolved: [],
      totals: { open: 0, acknowledged: 0, suppressed: 0, resolved: 0 },
      truncated: false,
    };
    if (!isUuid(instanceId)) return empty;
    const since = new Date(sinceMs);
    const inScope = `${ofInstance(2)} AND (f.status <> 'RESOLVED' OR f.resolved_at >= $3)`;
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows: counts } = await client.query<{ status: FindingStatus; n: string }>(
        `SELECT f.status, count(*) AS n FROM findings f
          WHERE f.organization_id = $1 AND ${inScope} GROUP BY f.status`,
        [orgId, instanceId, since],
      );
      const n = (s: FindingStatus) => Number(counts.find((c) => c.status === s)?.n ?? 0);
      const totals = {
        open: n('NEW') + n('OPEN'),
        acknowledged: n('ACKNOWLEDGED'),
        suppressed: n('SUPPRESSED'),
        resolved: n('RESOLVED'),
      };
      const { rows } = await client.query<FindingRow>(
        `${SELECT} AND ${inScope}
          ORDER BY CASE f.status WHEN 'RESOLVED' THEN 3 WHEN 'SUPPRESSED' THEN 2
                   WHEN 'ACKNOWLEDGED' THEN 1 ELSE 0 END,
                   ${ORDER.replace('ORDER BY ', '')}
          LIMIT $4`,
        [orgId, instanceId, since, REPORT_MAX_FINDINGS],
      );
      const { rows: ev } = rows.length
        ? await client.query<EvidenceRow & { finding_id: string; total: string }>(
            `SELECT * FROM (
               SELECT finding_id, ref, role, kind, description, metric, labels, evidence_values,
                      truncated, window_start, window_end,
                      row_number() OVER (PARTITION BY finding_id ORDER BY window_end DESC, ref) AS rn,
                      count(*) OVER (PARTITION BY finding_id) AS total
                 FROM finding_evidences
                WHERE organization_id = $1 AND finding_id = ANY($2::uuid[])) e
              WHERE rn <= $3
              ORDER BY finding_id, window_end, length(ref), ref`,
            [orgId, rows.map((r) => r.id), REPORT_MAX_EVIDENCE],
          )
        : { rows: [] };
      const byFinding = new Map<string, typeof ev>();
      for (const e of ev) byFinding.set(e.finding_id, [...(byFinding.get(e.finding_id) ?? []), e]);
      const out: ReportFindings = {
        open: [],
        acknowledged: [],
        suppressed: [],
        resolved: [],
        totals,
        truncated: false,
      };
      for (const r of rows) {
        const evs = byFinding.get(r.id) ?? [];
        const item: ReportFinding = {
          ...toSummary(r),
          recommendation: r.recommendation,
          ruleSetVersion: r.rule_set_version,
          evidence: evs.map((e) => ({
            ref: e.ref,
            role: e.role,
            kind: e.kind,
            description: e.description,
            metric: e.metric,
            labels: e.labels,
            values: e.evidence_values,
            truncated: e.truncated,
            windowStart: e.window_start.toISOString(),
            windowEnd: e.window_end.toISOString(),
          })),
          evidenceTruncated: evs.length > 0 && Number(evs[0]!.total) > evs.length,
        };
        if (r.status === 'RESOLVED') out.resolved.push(item);
        else if (r.status === 'SUPPRESSED') out.suppressed.push(item);
        else if (r.status === 'ACKNOWLEDGED') out.acknowledged.push(item);
        else out.open.push(item);
      }
      out.truncated =
        rows.length < totals.open + totals.acknowledged + totals.suppressed + totals.resolved;
      return out;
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
            ? 'Problema resolvido não muda de situação; se ele voltar, um novo é aberto.'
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
