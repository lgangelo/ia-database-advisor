import {
  type AgentSummary,
  COLLECTOR_CYCLES,
  type CollectorStatus,
  collectorIntervalMs,
  DASHBOARD_RANGES,
  type DashboardPoint,
  type DatabaseInstance,
  type Engine,
  ErrorCodes,
  getMetricDefinition,
  type LatestDataCollector,
  type LatestDataHistory,
  type LatestDataHistoryQuery,
  type LatestDataItem,
  type LatestDataQuery,
  type LatestDataReason,
  type LatestDataResponse,
  type LatestDataStatus,
  METRIC_CATALOG,
  type MetricName,
  metricSource,
  MIN_SLOW_INTERVAL_SECONDS,
} from '@advisor/contracts';
import { AppError, type Clock, isAppError } from '@advisor/core';
import { makeBuckets } from './dashboard';
import type { MetricsQueryService, RawSeries } from './query.service';

/**
 * Tela "Últimas coletas" (E10-11, D-22, T-120). Lê só pelo `MetricsQueryService` (RLS e escopo
 * de tenant, E10-02) numa janela curta: 3 × o maior intervalo efetivo dos coletores do banco,
 * até 3 h. O estado dos coletores vem do último heartbeat do agente (lido sob RLS) e das amostras
 * de `db_collector_up`. Sem amostra → `null` e um motivo; nunca zero, nunca motivo inventado.
 */

/** Intervalo de coleta quando o banco não define um (o mesmo padrão da config remota). */
export const LATEST_DATA_DEFAULT_INTERVAL_SEC = 60;
/** Teto da janela do último valor: com intervalo máximo de 1 h, 3 h cobrem 3 coletas lentas. */
export const LATEST_DATA_MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
/** Folga para entrega (buffer do agente, lote em trânsito) antes de chamar de atrasada. */
export const LATEST_DATA_LATE_GRACE_MS = 60_000;

/** Rótulos que não identificam a série para quem lê (já estão no alvo ou no coletor). */
const NOT_SERIES_LABELS = new Set(['instance_id', 'engine', 'environment', 'collector']);
/**
 * Recursos opcionais que o agente desliga. Agentes novos mandam o código (EXTENSION_MISSING,
 * QUERY_STORE_OFF); a 0.1.0 desativa sem código, e só por esses motivos nesses coletores, então a
 * falta de código nesses coletores é deduzida como o mesmo motivo (T-120).
 */
const PGSS_COLLECTORS = new Set(['postgresql.statements', 'postgresql.query_stats']);
const QUERY_STORE_COLLECTORS = new Set(['sqlserver.query_store']);
const PGSS_MESSAGE =
  'O pg_stat_statements não está instalado no banco da conexão (o agente não instala).';
const QUERY_STORE_MESSAGE = 'O Query Store não está ligado em nenhum banco acessível.';

export interface LatestDataServiceDeps {
  /** Banco lido sob RLS (InstancesService.get): de outra organização → 404. */
  instances: { get(orgId: string, instanceId: string): Promise<DatabaseInstance> };
  /** Agente lido sob RLS (AgentsService.get). */
  agents: { get(orgId: string, agentId: string): Promise<AgentSummary> };
  metrics: Pick<MetricsQueryService, 'rawSeries'>;
  clock: Clock;
}

interface CollectorRuns {
  runs: number;
  failures: number;
  lastRunAt: number | null;
  lastValue: number | null;
}

interface Context {
  engine: Engine;
  intervalSec: number;
  agent: AgentSummary;
  heartbeat: Map<string, CollectorStatus>;
  runs: Map<string, CollectorRuns>;
  /** Último db_up visto na janela (null = nenhum). */
  dbUp: number | null;
}

export function latestSeriesKey(metric: string, labels: Readonly<Record<string, string>>): string {
  const parts = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${JSON.stringify(labels[k])}`);
  return parts.length ? `${metric}{${parts.join(',')}}` : metric;
}

function seriesLabels(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (!NOT_SERIES_LABELS.has(k)) out[k] = v;
  return out;
}

const sorted = (s: RawSeries) => [...s.samples].sort((a, b) => a.t - b.t);

/** Variação por segundo entre as duas últimas amostras; queda = reinício (conta o valor novo). */
export function lastRate(samples: readonly { t: number; v: number }[]): number | null {
  if (samples.length < 2) return null;
  const a = samples[samples.length - 2]!;
  const b = samples[samples.length - 1]!;
  const dt = (b.t - a.t) / 1000;
  if (dt <= 0) return null;
  return (b.v >= a.v ? b.v - a.v : b.v) / dt;
}

function engineCollectors(engine: Engine): string[] {
  return Object.keys(COLLECTOR_CYCLES).filter((c) => c.startsWith(`${engine}.`));
}

export function latestDataWindowMs(intervalSec: number): number {
  return Math.min(
    3 * Math.max(intervalSec, MIN_SLOW_INTERVAL_SECONDS) * 1000,
    LATEST_DATA_MAX_WINDOW_MS,
  );
}

function reason(
  code: LatestDataReason['code'],
  message: string,
  detail: LatestDataReason['detail'] = null,
): LatestDataReason {
  return { code, message, detail };
}

/**
 * Motivo da falta ou do atraso, do mais certo ao menos certo. `missing` distingue "o coletor
 * rodou sem erro e não devolveu série" (só faz sentido sem dado) de atraso.
 */
export function explain(
  ctx: Context,
  metric: MetricName,
  collector: string | null,
  status: Exclude<LatestDataStatus, 'fresh'>,
): LatestDataReason {
  const def = getMetricDefinition(metric);
  if (def && !def.engines.includes(ctx.engine)) {
    return reason('not_in_engine', 'Esta métrica não existe nesta engine.');
  }
  if (!collector) {
    return reason('not_collected_by_agent', 'O agente ainda não coleta esta métrica nesta engine.');
  }
  if (ctx.agent.status !== 'online') {
    return reason(
      'agent_offline',
      ctx.agent.status === 'revoked'
        ? 'O agente foi revogado.'
        : ctx.agent.status === 'pending_install'
          ? 'O agente ainda não foi instalado.'
          : 'O agente parou de enviar heartbeat.',
    );
  }
  const instanceCollector = `${ctx.engine}.instance`;
  const inst = ctx.heartbeat.get(instanceCollector);
  if (collector !== instanceCollector && (ctx.dbUp === 0 || inst?.state === 'error')) {
    return reason(
      'database_unreachable',
      'O agente não consegue consultar o banco.',
      inst?.lastError ?? null,
    );
  }
  const hb = ctx.heartbeat.get(collector);
  const runs = ctx.runs.get(collector);
  if (hb?.state === 'error') {
    return reason('collector_error', `O coletor ${collector} falhou.`, hb.lastError);
  }
  if (hb?.state === 'disabled') {
    const code = hb.lastError?.code;
    if (code === 'EXTENSION_MISSING' || (!hb.lastError && PGSS_COLLECTORS.has(collector))) {
      return reason('extension_missing', PGSS_MESSAGE, hb.lastError);
    }
    if (code === 'QUERY_STORE_OFF' || (!hb.lastError && QUERY_STORE_COLLECTORS.has(collector))) {
      return reason('query_store_off', QUERY_STORE_MESSAGE, hb.lastError);
    }
    return reason(
      'collector_disabled',
      `O coletor ${collector} está desativado no agente.`,
      hb.lastError,
    );
  }
  if (hb?.state === 'starting') {
    return reason(
      'collector_starting',
      `O coletor ${collector} ainda não terminou a primeira execução.`,
    );
  }
  if (runs && runs.lastValue === 0) {
    return reason(
      'collector_error',
      `A última execução do coletor ${collector} falhou.`,
      hb?.lastError ?? null,
    );
  }
  if (status === 'missing' && runs && runs.runs > 0 && runs.failures === 0) {
    return reason(
      'no_series',
      `O coletor ${collector} rodou sem erro, mas não devolveu esta métrica (ex.: nada a contar no período).`,
    );
  }
  return reason('unknown', 'Motivo desconhecido.');
}

export class LatestDataService {
  constructor(private readonly deps: LatestDataServiceDeps) {}

  private async read(
    orgId: string,
    instanceId: string,
    metrics: MetricName[],
    startMs: number,
    endMs: number,
  ) {
    try {
      return await this.deps.metrics.rawSeries({ orgId, instanceId }, { metrics, startMs, endMs });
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

  async list(orgId: string, q: LatestDataQuery): Promise<LatestDataResponse> {
    // RLS: banco de outra organização → 404 antes de qualquer leitura de métricas.
    const instance = await this.deps.instances.get(orgId, q.targetId);
    const agent = await this.deps.agents.get(orgId, instance.agentId);
    const now = this.deps.clock.now().getTime();
    const intervalSec = instance.collectionIntervalSeconds ?? LATEST_DATA_DEFAULT_INTERVAL_SEC;
    const windowMs = latestDataWindowMs(intervalSec);
    const engineMetrics = METRIC_CATALOG.filter((d) => d.engines.includes(instance.engine)).map(
      (d) => d.name as MetricName,
    );
    const raw = await this.read(orgId, instance.id, engineMetrics, now - windowMs, now);
    return buildLatestData({ instance, agent, raw, now, windowMs, intervalSec, query: q });
  }

  async history(orgId: string, q: LatestDataHistoryQuery): Promise<LatestDataHistory> {
    const instance = await this.deps.instances.get(orgId, q.targetId);
    const now = this.deps.clock.now().getTime();
    const b = makeBuckets(now, DASHBOARD_RANGES[q.range]);
    // Um passo antes do início: o primeiro ponto do contador precisa da amostra anterior.
    // Métrica do servidor (T-121) não existe no escopo do banco: histórico vazio, sem ler.
    const raw =
      getMetricDefinition(q.metric)?.scope === 'instance'
        ? await this.read(orgId, instance.id, [q.metric], b.startMs - b.stepMs, b.endMs)
        : [];
    return buildHistory(q, raw, b);
  }
}

export interface BuildLatestDataInput {
  instance: DatabaseInstance;
  agent: AgentSummary;
  raw: readonly RawSeries[];
  now: number;
  windowMs: number;
  intervalSec: number;
  query: LatestDataQuery;
}

/** Função pura: séries cruas + heartbeat → linhas da tela (testável sem I/O). */
export function buildLatestData(input: BuildLatestDataInput): LatestDataResponse {
  const { instance, agent, raw, now, windowMs, intervalSec, query } = input;
  const engine = instance.engine;

  const heartbeat = new Map<string, CollectorStatus>();
  for (const c of agent.heartbeat?.collectors ?? []) {
    if (c.instanceRef === instance.id) heartbeat.set(c.id, c);
  }
  const runs = new Map<string, CollectorRuns>();
  let dbUp: { t: number; v: number } | null = null;
  for (const s of raw) {
    if (s.metric === 'db_up') {
      for (const p of s.samples) if (!dbUp || p.t > dbUp.t) dbUp = p;
    }
    if (s.metric !== 'db_collector_up') continue;
    const id = s.labels.collector;
    if (!id) continue;
    const r = runs.get(id) ?? { runs: 0, failures: 0, lastRunAt: null, lastValue: null };
    for (const p of sorted(s)) {
      r.runs += 1;
      if (p.v === 0) r.failures += 1;
      if (r.lastRunAt === null || p.t >= r.lastRunAt) {
        r.lastRunAt = p.t;
        r.lastValue = p.v;
      }
    }
    runs.set(id, r);
  }
  const ctx: Context = { engine, intervalSec, agent, heartbeat, runs, dbUp: dbUp?.v ?? null };

  const collectorIds = [
    ...new Set([...engineCollectors(engine), ...heartbeat.keys(), ...runs.keys()]),
  ].sort();
  const collectors: LatestDataCollector[] = collectorIds.map((id) => {
    const eff = collectorIntervalMs(id, intervalSec);
    const hb = heartbeat.get(id);
    const r = runs.get(id);
    return {
      id,
      cycle: eff.cycle,
      intervalMs: eff.intervalMs,
      state: hb?.state ?? 'unknown',
      lastRunAt: r?.lastRunAt != null ? new Date(r.lastRunAt).toISOString() : null,
      lastSuccessAt: hb?.lastSuccessAt ?? null,
      lastError: hb?.lastError ?? null,
      runsInWindow: r?.runs ?? 0,
      failuresInWindow: r?.failures ?? 0,
    };
  });

  const rows: LatestDataItem[] = [];
  const seenMetrics = new Set<string>();
  for (const s of raw) {
    if (s.metric === 'db_collector_up') continue;
    const samples = sorted(s);
    const last = samples[samples.length - 1];
    if (!last) continue;
    const def = getMetricDefinition(s.metric)!;
    const collector = s.labels.collector ?? metricSource(engine, s.metric);
    const expected = collector ? collectorIntervalMs(collector, intervalSec).intervalMs : null;
    const late = expected !== null && now - last.t > 2 * expected + LATEST_DATA_LATE_GRACE_MS;
    const status: LatestDataStatus = late ? 'late' : 'fresh';
    const labels = seriesLabels(s.labels);
    seenMetrics.add(s.metric);
    rows.push({
      key: latestSeriesKey(s.metric, labels),
      metric: s.metric,
      type: def.type,
      unit: def.unit,
      labels,
      collector,
      status,
      reason: status === 'late' ? explain(ctx, s.metric, collector, 'late') : null,
      lastSampleAt: new Date(last.t).toISOString(),
      value: last.v,
      ratePerSecond: def.type === 'counter' ? lastRate(samples) : null,
      expectedIntervalMs: expected,
    });
  }

  // Métricas do catálogo sem nenhuma série na janela: aparecem, com o motivo quando se sabe.
  for (const def of METRIC_CATALOG) {
    const metric = def.name as MetricName;
    // Métricas do servidor (host_*, T-121) têm página própria: não são "faltando" num banco.
    if (def.scope !== 'instance') continue;
    if (metric === 'db_collector_up' || seenMetrics.has(metric)) continue;
    const collector = def.engines.includes(engine) ? metricSource(engine, metric) : null;
    rows.push({
      key: metric,
      metric,
      type: def.type,
      unit: def.unit,
      labels: {},
      collector,
      status: 'missing',
      reason: explain(ctx, metric, collector, 'missing'),
      lastSampleAt: null,
      value: null,
      ratePerSecond: null,
      expectedIntervalMs: collector ? collectorIntervalMs(collector, intervalSec).intervalMs : null,
    });
  }

  const needle = query.q?.toLowerCase();
  const byName = new Set<string>(query.metrics ?? []);
  const filtered = rows.filter((r) => {
    if (query.collector && r.collector !== query.collector) return false;
    if (!needle && !byName.size) return true;
    if (byName.has(r.metric)) return true;
    if (!needle) return false;
    return (
      r.metric.includes(needle) ||
      (r.collector ?? '').toLowerCase().includes(needle) ||
      Object.values(r.labels).some((v) => v.toLowerCase().includes(needle))
    );
  });
  const counts = { fresh: 0, late: 0, missing: 0 };
  for (const r of filtered) counts[r.status] += 1;
  const visible = filtered
    .filter((r) => !query.status || r.status === query.status)
    .sort((a, b) =>
      a.metric === b.metric ? a.key.localeCompare(b.key) : a.metric.localeCompare(b.metric),
    );

  return {
    target: {
      type: 'instance',
      id: instance.id,
      name: instance.name,
      engine,
      agent: {
        id: agent.id,
        name: agent.name,
        status: agent.status,
        lastHeartbeatAt: agent.lastHeartbeatAt,
      },
    },
    generatedAt: new Date(now).toISOString(),
    windowMs,
    collectors,
    counts,
    total: visible.length,
    items: visible.slice(query.offset, query.offset + query.limit),
  };
}

/** Histórico de UMA série (métrica + rótulos exatos), em 60 intervalos, como o painel. */
export function buildHistory(
  q: LatestDataHistoryQuery,
  raw: readonly RawSeries[],
  b: ReturnType<typeof makeBuckets>,
): LatestDataHistory {
  const def = getMetricDefinition(q.metric)!;
  const wanted = latestSeriesKey(q.metric, (q.labels ?? {}) as Record<string, string>);
  const series = raw.filter(
    (s) => s.metric === q.metric && latestSeriesKey(s.metric, seriesLabels(s.labels)) === wanted,
  );
  const samples = series.flatMap((s) => s.samples).sort((x, y) => x.t - y.t);
  const bucket = (t: number) =>
    t < b.startMs || t >= b.endMs ? -1 : Math.floor((t - b.startMs) / b.stepMs);
  const empty = () => Array.from({ length: b.count }, () => null as number | null);
  const toPoints = (values: (number | null)[]): DashboardPoint[] =>
    values.map((v, i) => [b.startMs + i * b.stepMs, v]);

  const lastValue = empty();
  for (const p of samples) {
    const i = bucket(p.t);
    if (i >= 0) lastValue[i] = p.v;
  }
  const labels = (q.labels ?? {}) as Record<string, string>;
  const name = Object.values(labels).join(' · ');
  if (def.type === 'gauge') {
    return {
      metric: q.metric,
      type: def.type,
      labels,
      range: { key: q.range, startMs: b.startMs, endMs: b.endMs, stepMs: b.stepMs },
      series: { key: wanted, label: name || q.metric, unit: def.unit, points: toPoints(lastValue) },
      raw: null,
    };
  }
  // Contador: variação por segundo de cada par de amostras, média por intervalo.
  const sum = empty();
  const n = Array.from({ length: b.count }, () => 0);
  for (let k = 1; k < samples.length; k++) {
    const a = samples[k - 1]!;
    const c = samples[k]!;
    const i = bucket(c.t);
    const dt = (c.t - a.t) / 1000;
    if (i < 0 || dt <= 0) continue;
    sum[i] = (sum[i] ?? 0) + (c.v >= a.v ? c.v - a.v : c.v) / dt;
    n[i]! += 1;
  }
  const rate = sum.map((v, i) => (v === null ? null : v / n[i]!));
  return {
    metric: q.metric,
    type: def.type,
    labels,
    range: { key: q.range, startMs: b.startMs, endMs: b.endMs, stepMs: b.stepMs },
    series: {
      key: `${wanted}:rate`,
      label: `${name || q.metric} (por segundo)`,
      unit: def.unit,
      points: toPoints(rate),
    },
    raw: {
      key: `${wanted}:raw`,
      label: `${name || q.metric} (acumulado)`,
      unit: def.unit,
      points: toPoints(lastValue),
    },
  };
}
