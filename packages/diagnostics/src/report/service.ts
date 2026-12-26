import { recordAudit } from '@advisor/audit';
import {
  type AgentHeartbeatRequest,
  type DatabaseInstance,
  ErrorCodes,
  METRIC_CATALOG,
  REPORT_RANGES,
  type ReportRange,
  type TechnicalReport,
} from '@advisor/contracts';
import { AppError, type Clock, isAppError } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { MetricsQueryService, RawSeries } from '@advisor/telemetry';
import type pg from 'pg';
import type { RuleSet } from '../engine';
import { DEFAULT_RULE_SET } from '../rules';
import { buildTechnicalReport, type ReportFindings } from './build';
import { MetricsDigest, REPORT_CORE_METRICS } from './digest';

/** Mesmo padrão do agente e do avaliador quando o banco não define intervalo próprio. */
const DEFAULT_INTERVAL_SEC = 60;
/** Fatia de leitura: o limite padrão do MetricsQueryService. */
export const REPORT_CHUNK_MS = 24 * 60 * 60_000;

export interface ReportActor {
  orgId: string;
  userId: string;
}

export interface ReportRequestMeta {
  requestId?: string | null;
  ip?: string | null;
}

export interface TechnicalReportServiceDeps {
  pool: pg.Pool;
  /** Lê o banco sob RLS na organização (InstancesService.get): 404 se for de outra. */
  instances: { get(orgId: string, instanceId: string): Promise<DatabaseInstance> };
  metrics: Pick<MetricsQueryService, 'rawSeries' | 'hostSampledSeries'>;
  findings: {
    forReport(orgId: string, instanceId: string, sinceMs: number): Promise<ReportFindings>;
  };
  clock: Clock;
  ruleSet?: RuleSet;
}

interface ContextRow {
  organization_name: string;
  last_heartbeat_at: Date | null;
  last_heartbeat: Pick<AgentHeartbeatRequest, 'collectors'> | null;
}

/**
 * Laudo técnico exportável (D-06, T-114). Lê só pelo MetricsQueryService (escopo de tenant) e
 * pelos achados; o banco precisa ser da organização antes de qualquer leitura. Cada laudo gerado
 * entra na auditoria (`report.generated`).
 */
export class TechnicalReportService {
  constructor(private readonly deps: TechnicalReportServiceDeps) {}

  async generate(
    actor: ReportActor,
    instanceId: string,
    range: ReportRange,
    meta: ReportRequestMeta = {},
  ): Promise<TechnicalReport> {
    const { orgId } = actor;
    // RLS: banco de outra organização ou inexistente → 404 antes de qualquer leitura.
    const instance = await this.deps.instances.get(orgId, instanceId);
    const ctx = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<ContextRow>(
        `SELECT o.name AS organization_name, a.last_heartbeat_at, a.last_heartbeat
           FROM database_instances d
           JOIN organizations o ON o.id = d.organization_id
           LEFT JOIN agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
          WHERE d.id = $1 AND d.organization_id = $2 AND d.deleted_at IS NULL`,
        [instance.id, orgId],
      );
      return rows[0];
    });
    if (!ctx) throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');

    const now = this.deps.clock.now();
    const endMs = now.getTime();
    const startMs = endMs - REPORT_RANGES[range];
    const createdMs = Date.parse(instance.createdAt);
    const observedFromMs = Math.min(
      endMs,
      Math.max(startMs, Number.isFinite(createdMs) ? createdMs : startMs),
    );
    const intervalSeconds = instance.collectionIntervalSeconds ?? DEFAULT_INTERVAL_SEC;
    const collectors = (ctx.last_heartbeat?.collectors ?? []).filter(
      (c) => c.instanceRef === instance.id,
    );
    const digest = new MetricsDigest({
      fromMs: observedFromMs,
      endMs,
      intervalSeconds,
      expectedCollectors: collectors.filter((c) => c.state !== 'disabled').map((c) => c.id),
    });

    // Fatias de até 24 h, da mais antiga para a mais nova; a última lê todo o catálogo do engine
    // (presença das métricas de cada regra), as demais só o que o laudo resume.
    const all = METRIC_CATALOG.filter((m) => m.engines.includes(instance.engine)).map(
      (m) => m.name,
    );
    for (let s = observedFromMs; s < endMs; s += REPORT_CHUNK_MS) {
      const e = Math.min(s + REPORT_CHUNK_MS, endMs);
      const last = e >= endMs;
      digest.add(await this.read(orgId, instance.id, last ? all : REPORT_CORE_METRICS, s, e));
    }

    // Só para saber quais métricas do servidor chegaram na última hora cheia do período (T-148).
    const ruleSet = this.deps.ruleSet ?? DEFAULT_RULE_SET;
    const hostMetrics = [
      ...new Set(ruleSet.rules.filter((r) => r.scope === 'host').flatMap((r) => r.metrics)),
    ];
    const host = hostMetrics.length
      ? await this.unavailable(() =>
          this.deps.metrics.hostSampledSeries(
            { orgId, agentId: instance.agentId },
            { metrics: hostMetrics, startMs: endMs, endMs, stepMs: 60 * 60_000 },
          ),
        )
      : [];

    const findings = await this.deps.findings.forReport(orgId, instance.id, startMs);
    const report = buildTechnicalReport({
      generatedAt: now,
      organizationName: ctx.organization_name,
      instance,
      range,
      startMs,
      endMs,
      observedFromMs,
      intervalSeconds,
      digest,
      collectors,
      lastHeartbeatAt: ctx.last_heartbeat_at,
      findings,
      ruleSet,
      hostPresent: new Set(host.filter((s) => s.samples.length).map((s) => s.metric)),
    });

    await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      await recordAudit(client, {
        organizationId: orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'report.generated',
        targetType: 'database_instance',
        targetId: instance.id,
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
        metadata: {
          range,
          reportVersion: report.reportVersion,
          coverage: report.coverage.level,
          findingsOpen: report.findings.totals.open,
        },
      });
    });
    return report;
  }

  private async read(
    orgId: string,
    instanceId: string,
    metrics: readonly (typeof REPORT_CORE_METRICS)[number][],
    startMs: number,
    endMs: number,
  ): Promise<RawSeries[]> {
    return this.unavailable(() =>
      this.deps.metrics.rawSeries({ orgId, instanceId }, { metrics, startMs, endMs }),
    );
  }

  private async unavailable(read: () => Promise<RawSeries[]>): Promise<RawSeries[]> {
    try {
      return await read();
    } catch (err) {
      if (isAppError(err)) throw err;
      throw new AppError(
        'unavailable',
        ErrorCodes.METRICS_UNAVAILABLE,
        'As métricas estão indisponíveis no momento. Tente de novo em instantes.',
        undefined,
        { cause: err },
      );
    }
  }
}
