import { type Engine, METRIC_CATALOG, type MetricName } from '@advisor/contracts';
import type { Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { MetricsQueryService } from '@advisor/telemetry';
import type pg from 'pg';
import { evaluate, resolveParams, type RuleSet } from './engine';
import { planLifecycle } from './lifecycle';
import type { EvaluationInput } from './series';
import {
  applyLifecycle,
  type ApplyResult,
  loadUnresolved,
  lockInstanceForEvaluation,
} from './store';
import type { ExpectedCollector } from './types';

/** Intervalo quando o banco não define um (o mesmo padrão da config remota do agente). */
export const DEFAULT_COLLECTION_INTERVAL_SEC = 60;

const ALL_METRICS: readonly MetricName[] = METRIC_CATALOG.map((m) => m.name);

interface InstanceRow {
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

  /** Maior janela entre as regras do conjunto: uma única leitura serve a todas. */
  lookbackMs(): number {
    return Math.max(...this.deps.ruleSet.rules.map((r) => resolveParams(r).windowMs!));
  }

  async evaluateInstance(
    orgId: string,
    instanceId: string,
    windowEnd: number,
  ): Promise<EvaluationOutcome> {
    const { pool } = this.deps;
    const instance = await withTenant(pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<InstanceRow>(
        `SELECT d.engine, d.collection_interval_seconds, a.last_heartbeat
           FROM database_instances d JOIN agents a ON a.id = d.agent_id
          WHERE d.id = $1 AND d.deleted_at IS NULL AND a.revoked_at IS NULL`,
        [instanceId],
      );
      return rows[0];
    });
    if (!instance)
      return { status: 'skipped', reason: 'banco inexistente, removido ou sem agente' };

    const series = await this.deps.metrics.rawSeries(
      { orgId, instanceId },
      { metrics: ALL_METRICS, startMs: windowEnd - this.lookbackMs(), endMs: windowEnd },
    );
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
    const report = evaluate(input, this.deps.ruleSet);

    const applied = await withTenant(pool, { orgId }, async ({ client }) => {
      await lockInstanceForEvaluation(client, instanceId);
      const unresolved = await loadUnresolved(client, instanceId);
      return applyLifecycle(
        client,
        { orgId, instanceId, ruleSetVersion: report.ruleSetVersion, windowEnd },
        planLifecycle(unresolved, report),
      );
    });
    this.deps.logger.info(
      {
        orgId,
        instanceId,
        windowEnd: new Date(windowEnd).toISOString(),
        ruleSetVersion: report.ruleSetVersion,
        series: series.length,
        results: Object.fromEntries(report.results.map((r) => [r.ruleId, r.status])),
        ...applied,
      },
      'diagnóstico avaliado',
    );
    return { status: 'evaluated', findings: report.findings.length, ...applied };
  }
}
