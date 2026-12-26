import {
  collectorIntervalMs,
  type Engine,
  METRIC_CATALOG,
  type MetricName,
} from '@advisor/contracts';
import type { Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { MetricsQueryService, RawSeries } from '@advisor/telemetry';
import type pg from 'pg';
import {
  aggregateBaseline,
  BASELINE_SETTINGS,
  baselineSlotEnd,
  comparableWindows,
  summarizeWindow,
} from './baseline';
import { evaluate, type OpenFindingRef, resolveParams, type RuleSet } from './engine';
import { planLifecycle } from './lifecycle';
import type { EvaluationInput } from './series';
import {
  applyLifecycle,
  type ApplyResult,
  loadUnresolved,
  lockInstanceForEvaluation,
} from './store';
import type {
  EvaluationReport,
  ExpectedCollector,
  RuleBaseline,
  RuleDefinition,
  RuleId,
} from './types';

/** Intervalo quando o banco não define um (o mesmo padrão da config remota do agente). */
export const DEFAULT_COLLECTION_INTERVAL_SEC = 60;

// Só as de banco: as do servidor (escopo host, T-121) não têm instance_id.
const ALL_METRICS: readonly MetricName[] = METRIC_CATALOG.filter((m) => m.scope === 'instance').map(
  (m) => m.name,
);

const HOUR_MS = 60 * 60_000;
/** Métrica do servidor: até aqui, todas as amostras (6 h da DB-014 e folga); antes, uma por hora. */
const HOST_RAW_MS = 6.5 * HOUR_MS;

/** Heartbeat mais velho que isto não informa o buffer do agente (DB-010, T-110; provisório). */
export const HEARTBEAT_FRESH_MS = 10 * 60_000;

interface InstanceRow {
  org_status: string;
  agent_id: string;
  agent_name: string;
  /** Primeiro banco cadastrado (e não removido) do agente: responde pelo servidor (T-148). */
  speaks_for_server: boolean;
  engine: Engine;
  collection_interval_seconds: number | null;
  instance_created_at: Date;
  last_heartbeat_at: Date | null;
  last_heartbeat: {
    uptimeSeconds?: number;
    buffer?: { oldestAt?: string | null };
    collectors?: { id: string; instanceRef: string | null; state: string }[];
  } | null;
}

/**
 * Coletores esperados do banco (T-110): os que o último heartbeat declara para ele, exceto os
 * desligados, cada um com o intervalo efetivo do seu ciclo (rápido ou lento) e com a carência
 * a partir do mais recente entre o cadastro do banco, o início do agente e `graceFrom` (início
 * deste worker: enquanto a plataforma esteve fora, o agente não tinha para onde mandar).
 */
export function expectedCollectorsFor(
  row: Pick<
    InstanceRow,
    'collection_interval_seconds' | 'instance_created_at' | 'last_heartbeat_at' | 'last_heartbeat'
  >,
  instanceId: string,
  graceFrom = Number.NEGATIVE_INFINITY,
): ExpectedCollector[] {
  const seconds = row.collection_interval_seconds ?? DEFAULT_COLLECTION_INTERVAL_SEC;
  const hb = row.last_heartbeat;
  const agentStart =
    row.last_heartbeat_at && typeof hb?.uptimeSeconds === 'number'
      ? row.last_heartbeat_at.getTime() - hb.uptimeSeconds * 1000
      : Number.NEGATIVE_INFINITY;
  const since = Math.max(row.instance_created_at.getTime(), agentStart, graceFrom);
  return (hb?.collectors ?? [])
    .filter((c) => c.instanceRef === instanceId && c.state !== 'disabled')
    .map((c) => {
      const { cycle, intervalMs } = collectorIntervalMs(c.id, seconds);
      return { collector: c.id, intervalMs, cycle, since: Math.max(0, Math.round(since)) };
    });
}

/** Amostra mais antiga ainda no buffer do agente, se o heartbeat for recente (T-110). */
export function agentBacklogFrom(
  row: Pick<InstanceRow, 'last_heartbeat_at' | 'last_heartbeat'>,
  windowEnd: number,
): number | null {
  const oldest = row.last_heartbeat?.buffer?.oldestAt;
  if (!oldest || !row.last_heartbeat_at) return null;
  if (windowEnd - row.last_heartbeat_at.getTime() > HEARTBEAT_FRESH_MS) return null;
  const t = Date.parse(oldest);
  return Number.isFinite(t) ? t : null;
}

/** Cache das linhas de base por hora (E11-12): a mesma hora não relê o histórico. */
export interface BaselineCache {
  get(key: string): RuleBaseline | undefined;
  set(key: string, value: RuleBaseline): void;
}

/**
 * Cache em memória do processo (T-105): guarda só os números derivados (um por assunto), da
 * hora atual e da anterior; nada vai para o Redis. Réplicas do worker calculam cada uma a sua.
 */
export class MemoryBaselineCache implements BaselineCache {
  private readonly entries = new Map<string, RuleBaseline>();
  constructor(private readonly maxEntries = 20_000) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): RuleBaseline | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: RuleBaseline): void {
    for (const [k, v] of this.entries) {
      if (v.slotEnd < value.slotEnd - BASELINE_SETTINGS.slotMs) this.entries.delete(k);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, value);
  }
}

export interface DiagnosticsEvaluatorDeps {
  pool: pg.Pool;
  metrics: Pick<MetricsQueryService, 'rawSeries' | 'hostRawSeries' | 'hostSampledSeries'>;
  ruleSet: RuleSet;
  logger: Logger;
  /** Início do worker (epoch ms): o silêncio dos coletores só conta a partir daqui. */
  graceFrom?: number;
  /** Padrão: MemoryBaselineCache do próprio avaliador. */
  baselineCache?: BaselineCache;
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
  private readonly baselineCache: BaselineCache;
  /** Histórico por hora dos servidores: só a hora atual de cada agente. */
  private readonly hostHistory = new Map<string, { slot: number; series: RawSeries[] }>();

  constructor(private readonly deps: DiagnosticsEvaluatorDeps) {
    this.baselineCache = deps.baselineCache ?? new MemoryBaselineCache();
  }

  /**
   * Linhas de base das regras que as declaram (E11-12, T-105). Para cada duração de janela,
   * lê as janelas comparáveis (semanas e dias anteriores, mesma hora) pelo mesmo export cru
   * da avaliação e roda o `summarize` de cada regra nelas. Resultado cacheado pela hora:
   * dentro da mesma hora o histórico não é relido. Falha de leitura não derruba a
   * avaliação: a regra recebe o erro e volta ao limiar fixo (e a falha não é cacheada).
   */
  async baselines(
    orgId: string,
    instanceId: string,
    engine: Engine,
    windowEnd: number,
    expectedCollectors: readonly ExpectedCollector[],
  ): Promise<Partial<Record<RuleId, RuleBaseline>>> {
    const slotEnd = baselineSlotEnd(windowEnd);
    const out: Partial<Record<RuleId, RuleBaseline>> = {};
    const bySpan = new Map<number, RuleDefinition[]>();
    for (const rule of this.deps.ruleSet.rules) {
      if (!rule.baseline || !rule.engines.includes(engine)) continue;
      const cached = this.baselineCache.get(this.baselineKey(orgId, instanceId, rule, slotEnd));
      if (cached) {
        out[rule.id] = cached;
        continue;
      }
      bySpan.set(rule.baseline.spanMs, [...(bySpan.get(rule.baseline.spanMs) ?? []), rule]);
    }
    await Promise.all(
      [...bySpan].map(async ([spanMs, rules]) => {
        const windows = comparableWindows(windowEnd, spanMs);
        const metrics = [...new Set(rules.flatMap((r) => r.baseline!.metrics))];
        let perWindow;
        try {
          perWindow = await Promise.all(
            windows.map((w) =>
              this.deps.metrics.rawSeries(
                { orgId, instanceId },
                { metrics, startMs: w.start, endMs: w.end },
              ),
            ),
          );
        } catch (err) {
          this.deps.logger.warn(
            { orgId, instanceId, spanMs, err: { message: (err as Error).message } },
            'linha de base: falha ao ler o histórico; regras voltam ao limiar fixo',
          );
          for (const r of rules) {
            out[r.id] = {
              slotEnd,
              subjects: {},
              weeklyWindows: 0,
              dailyWindows: 0,
              error: 'falha ao ler o histórico de métricas',
            };
          }
          return;
        }
        for (const rule of rules) {
          const params = resolveParams(rule);
          const summaries = windows.map((w, i) =>
            summarizeWindow(rule.baseline!, w, perWindow[i]!, params, expectedCollectors),
          );
          const b = aggregateBaseline(slotEnd, summaries);
          this.baselineCache.set(this.baselineKey(orgId, instanceId, rule, slotEnd), b);
          out[rule.id] = b;
        }
      }),
    );
    return out;
  }

  private baselineKey(orgId: string, instanceId: string, rule: RuleDefinition, slotEnd: number) {
    return `${orgId}:${instanceId}:${rule.id}@${rule.version}:${slotEnd}`;
  }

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

  /**
   * Métricas do servidor do agente (T-148), no escopo da organização e do agente. Sem amostra, ou
   * com falha de leitura, devolve null: as regras do servidor não rodam e as do banco seguem.
   */
  private async hostSeries(
    orgId: string,
    agentId: string,
    windowEnd: number,
  ): Promise<RawSeries[] | null> {
    const { metrics, logger, ruleSet } = this.deps;
    const rules = ruleSet.rules.filter((r) => r.scope === 'host');
    if (!rules.length) return null;
    const names = (list: readonly RuleDefinition[]) => [...new Set(list.flatMap((r) => r.metrics))];
    const long = rules.filter((r) => resolveParams(r).windowMs! > HOST_RAW_MS);
    const scope = { orgId, agentId };
    try {
      const raw = await metrics.hostRawSeries(scope, {
        metrics: names(rules),
        startMs: windowEnd - HOST_RAW_MS,
        endMs: windowEnd,
      });
      if (!raw.some((s) => s.samples.length)) return null;
      if (!long.length) return raw;
      const slot = Math.floor((windowEnd - HOST_RAW_MS) / HOUR_MS) * HOUR_MS;
      const key = `${orgId}:${agentId}`;
      let history = this.hostHistory.get(key);
      if (history?.slot !== slot) {
        const lookback = Math.max(...long.map((r) => resolveParams(r).windowMs!));
        const series = await metrics.hostSampledSeries(scope, {
          metrics: names(long),
          startMs: slot - Math.ceil((lookback - HOST_RAW_MS) / HOUR_MS) * HOUR_MS,
          endMs: slot,
          stepMs: HOUR_MS,
        });
        history = { slot, series };
        this.hostHistory.delete(key);
        this.hostHistory.set(key, history);
        if (this.hostHistory.size > 2000) {
          this.hostHistory.delete(this.hostHistory.keys().next().value!);
        }
      }
      return [...history.series, ...raw];
    } catch (err) {
      logger.warn(
        { orgId, agentId, err: { message: (err as Error).message } },
        'falha ao ler as métricas do servidor; regras do servidor puladas nesta rodada',
      );
      return null;
    }
  }

  async evaluateInstance(
    orgId: string,
    instanceId: string,
    windowEnd: number,
  ): Promise<EvaluationOutcome> {
    const { pool } = this.deps;
    const instance = await withTenant(pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<InstanceRow>(
        `SELECT o.status AS org_status, d.engine, d.collection_interval_seconds,
                d.created_at AS instance_created_at, a.last_heartbeat_at, a.last_heartbeat,
                a.id AS agent_id, a.name AS agent_name,
                NOT EXISTS (
                  SELECT 1 FROM database_instances s
                   WHERE s.agent_id = d.agent_id AND s.organization_id = d.organization_id
                     AND s.deleted_at IS NULL
                     AND (s.created_at, s.id) < (d.created_at, d.id)) AS speaks_for_server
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
    const expectedCollectors = expectedCollectorsFor(instance, instanceId, this.deps.graceFrom);

    const baselines = await this.baselines(
      orgId,
      instanceId,
      instance.engine,
      windowEnd,
      expectedCollectors,
    );

    const host = instance.speaks_for_server
      ? await this.hostSeries(orgId, instance.agent_id, windowEnd)
      : null;

    const input: EvaluationInput = {
      instance: { instanceId, engine: instance.engine, capabilities: [] },
      windowEnd,
      ...(host && { server: { name: instance.agent_name } }),
      series: [...series, ...(host ?? [])].map((s) => ({
        metric: s.metric,
        labels: s.labels,
        samples: [...s.samples],
      })),
      expectedCollectors,
      agentBacklogFrom: agentBacklogFrom(instance, windowEnd),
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
      const report = evaluate(input, this.deps.ruleSet, { openFindings, baselines });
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
