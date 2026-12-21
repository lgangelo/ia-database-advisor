import { type Engine, METRIC_CATALOG, type MetricName } from '@advisor/contracts';
import type { Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { MetricsQueryService } from '@advisor/telemetry';
import type pg from 'pg';
import { evaluate, type OpenFindingRef, resolveParams, type RuleSet } from './engine';
import { planLifecycle } from './lifecycle';
import type { EvaluationInput } from './series';
import {
  applyLifecycle,
  type ApplyResult,
  loadUnresolved,
  lockInstanceForEvaluation,
} from './store';
import type { EvaluationReport, ExpectedCollector } from './types';

/** Intervalo quando o banco não define um (o mesmo padrão da config remota do agente). */
export const DEFAULT_COLLECTION_INTERVAL_SEC = 60;

const ALL_METRICS: readonly MetricName[] = METRIC_CATALOG.map((m) => m.name);

interface InstanceRow {
  org_status: string;
  engine: Engine;
  collection_interval_seconds: number | null;
  last_heartbeat: {
    collectors?: { id: string; instanceRef: string | null; state: string }[];
  } | null;
}

export interface DiagnosticsEvaluatorDeps {
  pool: pg.Pool;
  metrics: Pick<MetricsQueryService, 'rawSeries'>;
  ruleSet: RuleSet;
  logger: Logger;
}

export type EvaluationOutcome =
  { status: 'skipped'; reason: string } | ({ status: 'evaluated'; findings: number } & ApplyResult);

/**
 * Avaliação de um banco numa janela (fila `diagnostics.evaluate`): lê as séries pelo
 * `MetricsQueryService` (escopo de tenant), roda o rule engine e aplica o ciclo de vida.
 * Coletores esperados = os que o último heartbeat do agente declara para este banco
 * (exceto os desligados).
 */
export class DiagnosticsEvaluator {
  constructor(private readonly deps: DiagnosticsEvaluatorDeps) {}

  /** Maior janela entre as regras do conjunto. */
  lookbackMs(): number {
    return Math.max(...this.deps.ruleSet.rules.map((r) => resolveParams(r).windowMs!));
  }

  /**
   * Métricas agrupadas pela janela de leitura: cada métrica é lida pela maior janela entre
   * as regras que a declaram em `metrics` (a DB-005 lê 6 h de tamanho, não de tudo).
   * Métrica que nenhuma regra usa não é lida.
   */
  metricLookbacks(): Map<number, MetricName[]> {
    const byMetric = new Map<MetricName, number>();
    for (const rule of this.deps.ruleSet.rules) {
      const windowMs = resolveParams(rule).windowMs!;
      for (const m of rule.metrics) byMetric.set(m, Math.max(byMetric.get(m) ?? 0, windowMs));
    }
    const groups = new Map<number, MetricName[]>();
    for (const m of ALL_METRICS) {
      const ms = byMetric.get(m);
      if (ms !== undefined) groups.set(ms, [...(groups.get(ms) ?? []), m]);
    }
    return groups;
  }

  async evaluateInstance(
    orgId: string,
    instanceId: string,
    windowEnd: number,
  ): Promise<EvaluationOutcome> {
    const { pool } = this.deps;
    const instance = await withTenant(pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<InstanceRow>(
        `SELECT o.status AS org_status, d.engine, d.collection_interval_seconds, a.last_heartbeat
           FROM database_instances d
           JOIN agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
           JOIN organizations o ON o.id = d.organization_id
          WHERE d.id = $1 AND d.organization_id = $2
            AND d.deleted_at IS NULL AND a.revoked_at IS NULL`,
        [instanceId, orgId],
      );
      return rows[0];
    });
    if (!instance)
      return { status: 'skipped', reason: 'banco inexistente, removido ou sem agente' };
    // Job já na fila quando a organização foi encerrada: não grava nada nela.
    if (instance.org_status !== 'active')
      return this.skipInactive(orgId, instanceId, instance.org_status);

    const series = (
      await Promise.all(
        [...this.metricLookbacks()].map(([lookbackMs, metrics]) =>
          this.deps.metrics.rawSeries(
            { orgId, instanceId },
            { metrics, startMs: windowEnd - lookbackMs, endMs: windowEnd },
          ),
        ),
      )
    ).flat();
    const intervalMs =
      (instance.collection_interval_seconds ?? DEFAULT_COLLECTION_INTERVAL_SEC) * 1000;
    const expectedCollectors: ExpectedCollector[] = (instance.last_heartbeat?.collectors ?? [])
      .filter((c) => c.instanceRef === instanceId && c.state !== 'disabled')
      .map((c) => ({ collector: c.id, intervalMs }));

    const input: EvaluationInput = {
      instance: { instanceId, engine: instance.engine, capabilities: [] },
      windowEnd,
      series: series.map((s) => ({ metric: s.metric, labels: s.labels, samples: [...s.samples] })),
      expectedCollectors,
    };
    type Applied =
      | { readonly inactive: string }
      | { readonly report: EvaluationReport; readonly result: ApplyResult };
    const applied = await withTenant(pool, { orgId }, async ({ client }): Promise<Applied> => {
      // Rechecagem na transação da gravação, com FOR SHARE: o encerramento (UPDATE da
      // organização) espera esta gravação terminar ou acontece antes e ela não grava.
      const { rows: org } = await client.query<{ status: string }>(
        'SELECT status FROM organizations WHERE id = $1 FOR SHARE',
        [orgId],
      );
      if (org[0]?.status !== 'active') return { inactive: org[0]?.status ?? 'removida' };
      await lockInstanceForEvaluation(client, instanceId);
      const unresolved = await loadUnresolved(client, instanceId);
      // Avalia depois de ler os achados abertos: histerese (DB-004) e supressão (DB-010).
      const openFindings: OpenFindingRef[] = unresolved.map((f) => ({
        ruleId: f.ruleId,
        subject: f.dedupKey.slice(`${f.ruleId}:${instanceId}:`.length),
      }));
      const report = evaluate(input, this.deps.ruleSet, { openFindings });
      const result = await applyLifecycle(
        client,
        { orgId, instanceId, ruleSetVersion: report.ruleSetVersion, windowEnd },
        planLifecycle(unresolved, report),
      );
      return { report, result };
    });
    if ('inactive' in applied) return this.skipInactive(orgId, instanceId, applied.inactive);
    const { report, result } = applied;
    this.deps.logger.info(
      {
        orgId,
        instanceId,
        windowEnd: new Date(windowEnd).toISOString(),
        ruleSetVersion: report.ruleSetVersion,
        series: series.length,
        results: Object.fromEntries(report.results.map((r) => [r.ruleId, r.status])),
        ...result,
      },
      'diagnóstico avaliado',
    );
    return { status: 'evaluated', findings: report.findings.length, ...result };
  }

  private skipInactive(orgId: string, instanceId: string, orgStatus: string): EvaluationOutcome {
    this.deps.logger.info(
      { orgId, instanceId, orgStatus },
      'diagnóstico ignorado: organização não está ativa',
    );
    return { status: 'skipped', reason: `organização ${orgStatus}` };
  }
}
