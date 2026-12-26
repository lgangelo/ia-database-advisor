import {
  DASHBOARD_BUCKETS,
  dashboardBuckets,
  DASHBOARD_RANGES,
  type DashboardPoint,
  type DashboardRange,
  type DashboardStat,
  type DashboardTopItem,
  type DatabaseInstance,
  ErrorCodes,
  type GlobalDashboard,
  type GlobalDashboardInstance,
  type InstanceEnvironment,
  type InstanceHealth,
  type InstanceDashboard,
  type DashboardSeries,
  METRIC_CATALOG,
  type MetricName,
  type MetricUnit,
} from '@advisor/contracts';
import { AppError, type Clock, isAppError } from '@advisor/core';
import type { MetricsQueryService, RawSeries } from './query.service';
import {
  backupHistory,
  notApplicable,
  routineStatus,
  standbyLag,
  standbyStatus,
} from './continuity';
import { ioLatency, logUsage, volumeUsage } from './server-usage';
import {
  backupStatus,
  databaseStates,
  deadlockSeries,
  growthOf,
  sizeSeries,
  statementUsage,
  tableUsage,
} from './usage';
import { isLongWindow, readWindow, SAMPLES_PER_BUCKET } from './window';

/**
 * Dashboard por banco (E10-03, E10-06). Só lê pelo `MetricsQueryService` (escopo de tenant,
 * E10-02); aqui ficam apenas contas sobre as amostras cruas: agrupar em intervalos, somar bancos,
 * calcular aumento de contadores com reinício. Sem dado → null, nunca 0 inventado.
 */

export interface Buckets {
  readonly startMs: number;
  readonly endMs: number;
  readonly stepMs: number;
  readonly count: number;
}

export function makeBuckets(endMs: number, rangeMs: number, count = DASHBOARD_BUCKETS): Buckets {
  const stepMs = Math.max(1000, Math.ceil(rangeMs / count / 1000) * 1000);
  // Alinha o fim ao passo: o mesmo instante gera os mesmos intervalos (cache e comparação). Nas
  // janelas longas o ponto tem horas, e o fim cairia no futuro: alinha à amostragem.
  const align = stepMs * count > DASHBOARD_RANGES['24h'] ? stepMs / SAMPLES_PER_BUCKET : stepMs;
  const alignedEnd = Math.ceil(endMs / align) * align;
  return { startMs: alignedEnd - stepMs * count, endMs: alignedEnd, stepMs, count };
}

function bucketOf(b: Buckets, t: number): number {
  if (t < b.startMs || t >= b.endMs) return -1;
  return Math.floor((t - b.startMs) / b.stepMs);
}

const byTime = (s: Pick<RawSeries, 'samples'>) => [...s.samples].sort((a, c) => a.t - c.t);

/**
 * Gauges somados entre séries (ex.: sessões de cada `database`): em cada intervalo, o último valor
 * de cada série; o intervalo é null se nenhuma série teve amostra nele.
 */
export function gaugeBuckets(series: readonly RawSeries[], b: Buckets): (number | null)[] {
  const out: (number | null)[] = Array.from({ length: b.count }, () => null);
  for (const s of series) {
    const last = new Map<number, number>();
    for (const { t, v } of byTime(s)) {
      const i = bucketOf(b, t);
      if (i >= 0) last.set(i, v);
    }
    for (const [i, v] of last) out[i] = (out[i] ?? 0) + v;
  }
  return out;
}

/** Valor de cada ponto quando há várias amostras nele. */
export type PointValue = 'last' | 'peak' | 'mean';

/** Até quantas vezes o espaço normal entre amostras o último valor ainda vale no gráfico. */
const HOLD_GAPS = 2.5;

/**
 * Como `gaugeBuckets`, para gráfico: com coleta mais lenta que o ponto (tamanho dos bancos a cada
 * 5 min, janela de 15 min), o último valor vale até a coleta seguinte. Buraco maior que o normal
 * continua buraco. `peak`: o maior valor de cada ponto, para um pico curto não sumir em 24 h.
 */
export function heldBuckets(
  series: readonly RawSeries[],
  b: Buckets,
  value: PointValue = 'last',
): (number | null)[] {
  const out: (number | null)[] = Array.from({ length: b.count }, () => null);
  for (const s of value === 'peak' ? [sumByTime(series)] : series) {
    const samples = byTime(s);
    const hold = HOLD_GAPS * typicalGap(samples);
    const found = new Map<number, number[]>();
    for (const { t, v } of samples) {
      const i = bucketOf(b, t);
      if (i >= 0) found.set(i, [...(found.get(i) ?? []), v]);
    }
    const pick = (v: readonly number[]) =>
      value === 'peak'
        ? Math.max(...v)
        : value === 'mean'
          ? v.reduce((x, y) => x + y, 0) / v.length
          : v[v.length - 1]!;
    let k = -1;
    for (let i = 0; i < b.count; i++) {
      const start = b.startMs + i * b.stepMs;
      while (k + 1 < samples.length && samples[k + 1]!.t < start) k++;
      const before = samples[k];
      const own = found.get(i);
      const v = own
        ? pick(own)
        : before && start - before.t <= hold && hold > 0
          ? before.v
          : undefined;
      // Depois da última amostra não há coleta seguinte para confirmar: só até o presente medido.
      if (v !== undefined && (own || k + 1 < samples.length)) out[i] = (out[i] ?? 0) + v;
    }
  }
  return out;
}

/** Soma séries da mesma coleta (mesmo horário): sessões por banco viram o total de cada instante. */
function sumByTime(series: readonly RawSeries[]): Pick<RawSeries, 'samples'> {
  const at = new Map<number, number>();
  for (const s of series) for (const { t, v } of s.samples) at.set(t, (at.get(t) ?? 0) + v);
  return { samples: [...at].map(([t, v]) => ({ t, v })) };
}

function typicalGap(sorted: readonly { t: number }[]): number {
  const gaps = sorted.slice(1).map((p, k) => p.t - sorted[k]!.t);
  return gaps.sort((x, y) => x - y)[Math.floor((gaps.length - 1) / 2)] ?? 0;
}

/**
 * Aumento de contadores por intervalo, somado entre séries. Queda de valor = reinício do
 * contador: conta o valor novo inteiro (como `increase` do Prometheus). O aumento vai para o
 * intervalo da amostra mais nova do par.
 */
export function counterIncreaseBuckets(
  series: readonly RawSeries[],
  b: Buckets,
): (number | null)[] {
  const out: (number | null)[] = Array.from({ length: b.count }, () => null);
  for (const s of series) {
    const samples = byTime(s);
    for (let k = 1; k < samples.length; k++) {
      const i = bucketOf(b, samples[k]!.t);
      if (i < 0) continue;
      const prev = samples[k - 1]!.v;
      const cur = samples[k]!.v;
      out[i] = (out[i] ?? 0) + (cur >= prev ? cur - prev : cur);
    }
  }
  return out;
}

/** Acima de tantas vezes o espaço normal entre amostras, o trecho é falta de dado, não coleta. */
const MAX_RATE_GAP = 3;

/**
 * Variação por ms de contadores, somada entre séries. Divide pelo tempo real entre as amostras, não
 * pela largura do intervalo do gráfico: com 15 s por ponto e coleta a cada 60 s, dividir pela largura
 * multiplicava o valor por 4. Os pontos entre duas coletas recebem a mesma taxa; um buraco maior que
 * o normal continua sem dado.
 */
export function counterRateBuckets(series: readonly RawSeries[], b: Buckets): (number | null)[] {
  const out: (number | null)[] = Array.from({ length: b.count }, () => null);
  const at = (t: number) => Math.floor((t - b.startMs) / b.stepMs);
  for (const s of series) {
    const samples = byTime(s);
    const typical = typicalGap(samples);
    const sum = new Map<number, { rise: number; ms: number }>();
    for (let k = 1; k < samples.length; k++) {
      const prev = samples[k - 1]!;
      const cur = samples[k]!;
      const ms = cur.t - prev.t;
      const last = at(cur.t);
      if (ms <= 0 || last < 0 || last >= b.count) continue;
      const rise = cur.v >= prev.v ? cur.v - prev.v : cur.v;
      const first =
        ms > MAX_RATE_GAP * typical ? last : Math.min(last, Math.max(0, at(prev.t) + 1));
      for (let i = first; i <= last; i++) {
        const acc = sum.get(i) ?? { rise: 0, ms: 0 };
        sum.set(i, { rise: acc.rise + rise, ms: acc.ms + ms });
      }
    }
    for (const [i, { rise, ms }] of sum) out[i] = (out[i] ?? 0) + rise / ms;
  }
  return out;
}

function sumNullable(values: readonly (number | null)[]): number | null {
  let total: number | null = null;
  for (const v of values) if (v !== null) total = (total ?? 0) + v;
  return total;
}

function lastSampleAt(series: readonly RawSeries[]): string | null {
  let max = -Infinity;
  for (const s of series) for (const { t } of s.samples) if (t > max) max = t;
  return Number.isFinite(max) ? new Date(max).toISOString() : null;
}

export function statOf(
  values: readonly (number | null)[],
  unit: MetricUnit,
  series: readonly RawSeries[],
): DashboardStat {
  const withData = values.filter((v): v is number => v !== null);
  return {
    current: withData.length ? withData[withData.length - 1]! : null,
    first: withData.length > 1 ? withData[0]! : null,
    unit,
    lastSampleAt: lastSampleAt(series),
  };
}

export function points(b: Buckets, values: readonly (number | null)[]): DashboardPoint[] {
  return values.map((v, i) => [b.startMs + i * b.stepMs, v]);
}

export function groupBy(series: readonly RawSeries[], label: string): Map<string, RawSeries[]> {
  const out = new Map<string, RawSeries[]>();
  for (const s of series) {
    const key = s.labels[label] ?? '';
    out.set(key, [...(out.get(key) ?? []), s]);
  }
  return out;
}

export function latestValue(series: readonly RawSeries[]): { v: number; t: number } | null {
  let best: { v: number; t: number } | null = null;
  for (const s of series) for (const p of s.samples) if (!best || p.t > best.t) best = p;
  return best;
}

const TOP = 5;
const MAX_WAIT_CLASSES = 12;

/** Monta o dashboard a partir das séries cruas da janela. Função pura (testável sem I/O). */
export function buildInstanceDashboard(
  instance: DatabaseInstance,
  range: DashboardRange,
  b: Buckets,
  raw: readonly RawSeries[],
  now: Date,
  /** Amostras do período anterior, já deslocadas para o eixo do atual. */
  previous: readonly RawSeries[] = [],
): InstanceDashboard {
  const of = (m: MetricName) => raw.filter((s) => s.metric === m && s.samples.length > 0);

  const active = of('db_active_sessions');
  const blocked = of('db_blocked_sessions');
  const conns = of('db_connections_total');
  const usable = of('db_connections_usable_max');
  // Em janela longa, o último valor do dia cai sempre na mesma hora: vale o pico.
  const level: PointValue = isLongWindow(b) ? 'peak' : 'last';
  const activeB = gaugeBuckets(active, b);
  const blockedB = gaugeBuckets(blocked, b);
  const connsB = gaugeBuckets(conns, b);
  const usableB = gaugeBuckets(usable, b);
  // Uso só quando há limite (> 0): no SQL Server 0 quer dizer "sem limite configurado".
  const usageB = connsB.map((c, i) => {
    const max = usableB[i];
    return c !== null && max !== null && max !== undefined && max > 0 ? c / max : null;
  });

  // Waits: aumento do contador por classe e intervalo, convertido para ms de espera por segundo.
  const waitTotals: { cls: string; total: number; rate: (number | null)[] }[] = [];
  for (const [cls, group] of groupBy(of('db_wait_duration_ms'), 'wait_class')) {
    const total = sumNullable(counterIncreaseBuckets(group, b));
    if (total !== null)
      waitTotals.push({ cls: cls || '(sem classe)', total, rate: counterRateBuckets(group, b) });
  }
  waitTotals.sort((x, y) => y.total - x.total || x.cls.localeCompare(y.cls));
  const shown = waitTotals.slice(0, MAX_WAIT_CLASSES);
  const cells: [number, number, number][] = [];
  shown.forEach((w, ci) =>
    w.rate.forEach((v, bi) => {
      if (v !== null) cells.push([bi, ci, Math.round(v * 1000 * 100) / 100]);
    }),
  );

  const sizes: DashboardTopItem[] = [];
  for (const [db, group] of groupBy(of('db_database_size_bytes'), 'database')) {
    const last = latestValue(group);
    if (last) sizes.push({ label: db || '(instância)', value: last.v });
  }
  sizes.sort((x, y) => y.value - x.value || x.label.localeCompare(y.label));

  const collectors = [...groupBy(of('db_collector_up'), 'collector')]
    .map(([collector, group]) => {
      const last = latestValue(group);
      const all = group.flatMap((s) => s.samples);
      return {
        collector: collector || '(sem nome)',
        up: last ? last.v === 1 : null,
        lastSampleAt: last ? new Date(last.t).toISOString() : null,
        failures: all.filter((p) => p.v === 0).length,
        samples: all.length,
      };
    })
    .sort((x, y) => x.collector.localeCompare(y.collector));

  const rate = (m: MetricName, from: readonly RawSeries[] = raw) =>
    counterRateBuckets(
      from.filter((s) => s.metric === m),
      b,
    ).map((v) => (v === null ? null : v * 1000));
  /** Série só quando algum ponto tem valor: gráfico vazio vira texto, não linha em zero. */
  const line = (
    key: string,
    label: string,
    unit: MetricUnit,
    values: readonly (number | null)[],
  ): DashboardSeries[] =>
    values.some((v) => v !== null) ? [{ key, label, unit, points: points(b, values) }] : [];

  const latency = ioLatency(raw, b);
  const logs = logUsage(raw, b, level);

  const up = latestValue(of('db_up'));
  const optional = notApplicable(raw);
  const expected = METRIC_CATALOG.filter(
    (m) => m.engines.includes(instance.engine) && (!optional.has(m.name) || of(m.name).length > 0),
  ).map((m) => m.name);
  const received = expected.filter((m) => of(m).length > 0);
  const missing = expected.filter((m) => !received.includes(m));

  return {
    instance,
    range: { key: range, startMs: b.startMs, endMs: b.endMs, stepMs: b.stepMs },
    generatedAt: now.toISOString(),
    hasData: raw.some((s) => s.samples.length > 0),
    availability: {
      up: up ? up.v === 1 : null,
      lastSampleAt: up ? new Date(up.t).toISOString() : null,
    },
    stats: {
      activeSessions: statOf(activeB, 'sessions', active),
      blockedSessions: statOf(blockedB, 'sessions', blocked),
      connections: statOf(connsB, 'connections', conns),
      connectionsUsableMax: statOf(usableB, 'connections', usable),
      connectionUsage: statOf(usageB, 'ratio', [...conns, ...usable]),
      cacheHitRatio: statOf(
        gaugeBuckets(of('db_cache_hit_ratio'), b),
        'ratio',
        of('db_cache_hit_ratio'),
      ),
      cpuUsage: statOf(
        gaugeBuckets(of('db_cpu_usage_ratio'), b),
        'ratio',
        of('db_cpu_usage_ratio'),
      ),
      deadlocks: { total: sumNullable(counterIncreaseBuckets(of('db_deadlocks_total'), b)) },
    },
    series: {
      sessions: [
        {
          key: 'active',
          label: 'Sessões ativas',
          unit: 'sessions',
          points: points(b, heldBuckets(active, b, 'peak')),
        },
        {
          key: 'blocked',
          label: 'Sessões bloqueadas',
          unit: 'sessions',
          points: points(b, heldBuckets(blocked, b, 'peak')),
        },
      ],
      connections: [
        {
          key: 'open',
          label: 'Conexões abertas',
          unit: 'connections',
          points: points(b, heldBuckets(conns, b, level)),
        },
        // 0 = sem limite configurado (SQL Server): não é uma linha no gráfico.
        ...(usableB.some((v) => v !== null && v > 0)
          ? [
              {
                key: 'usable_max',
                label: 'Limite utilizável',
                unit: 'connections' as const,
                points: points(b, heldBuckets(usable, b, level)),
              },
            ]
          : []),
      ],
      transactions: line(
        'transactions',
        'Transações por segundo',
        'count',
        rate('db_transactions_total'),
      ),
      io: [
        ...line('read', 'Leitura', 'bytes', rate('db_io_read_bytes_total')),
        ...line('write', 'Escrita', 'bytes', rate('db_io_write_bytes_total')),
      ],
      cache: line(
        'cache',
        'Acerto de cache',
        'ratio',
        heldBuckets(of('db_cache_hit_ratio'), b, 'mean'),
      ),
      cpu: line('cpu', 'CPU do banco', 'ratio', heldBuckets(of('db_cpu_usage_ratio'), b, 'mean')),
      deadlocks: deadlockSeries(of('db_deadlocks_total'), b),
      size: sizeSeries(of('db_database_size_bytes'), b),
      batches: line('batches', 'Comandos por segundo', 'count', rate('db_batch_requests_total')),
      pageLife: line(
        'page_life',
        'Tempo na memória',
        'ms',
        heldBuckets(of('db_page_life_expectancy_ms'), b, 'mean'),
      ),
      ioLatency: latency.series,
      standbyLag: standbyLag(of('db_standby_lag_ms'), b),
      logUsed: logs.series,
      serverMemory: [
        ...line('total', 'Total', 'bytes', heldBuckets(of('db_server_memory_total_bytes'), b)),
        ...line('free', 'Livre', 'bytes', heldBuckets(of('db_server_memory_available_bytes'), b)),
      ],
    },
    previous: {
      transactions: line(
        'previous',
        'Período anterior',
        'count',
        rate('db_transactions_total', previous),
      ),
      connections: line(
        'previous',
        'Período anterior',
        'connections',
        heldBuckets(
          previous.filter((s) => s.metric === 'db_connections_total'),
          b,
          level,
        ),
      ),
    },
    statements: {
      windowMs: Math.min(b.stepMs * b.count, DASHBOARD_RANGES['24h']),
      items: statementUsage(raw, isLongWindow(b) ? 0 : b.startMs),
    },
    tables: tableUsage(raw, b),
    backups: backupStatus(raw, now.getTime()),
    backupHistory: backupHistory(raw, now.getTime()),
    standbys: standbyStatus(raw, now.getTime()),
    routines: routineStatus(raw, now.getTime()),
    databaseStates: databaseStates(of('db_database_state')),
    ioByDatabase: latency.databases,
    logs: logs.databases,
    volumes: volumeUsage(raw),
    growth: growthOf(of('db_database_size_bytes')),
    waits: {
      classes: shown.map((w) => w.cls),
      buckets: Array.from({ length: b.count }, (_, i) => b.startMs + i * b.stepMs),
      cells,
      top: waitTotals.slice(0, TOP).map((w) => ({ label: w.cls, value: w.total })),
    },
    topDatabasesBySize: sizes.slice(0, TOP),
    collectors,
    coverage: {
      expected,
      received,
      missing,
      ratio: expected.length ? received.length / expected.length : 0,
    },
  };
}

export interface InstanceDashboardServiceDeps {
  instances: { get(orgId: string, instanceId: string): Promise<DatabaseInstance> };
  metrics: Pick<MetricsQueryService, 'rawSeries' | 'sampledSeries'>;
  clock: Clock;
}

/**
 * Por quanto tempo o painel calculado de um banco é reaproveitado. A janela de 24 h lê muito mais
 * amostras e muda devagar; as curtas ficam abaixo dos 30 s de atualização da tela.
 */
export const DASHBOARD_CACHE_MS: Record<DashboardRange, number> = {
  '15m': 15_000,
  '1h': 15_000,
  '6h': 30_000,
  '24h': 60_000,
  '7d': 5 * 60_000,
  '30d': 10 * 60_000,
};
/** Painéis guardados por processo; ao passar, sai o mais antigo. */
const DASHBOARD_CACHE_MAX = 500;

/**
 * Janela máxima que o MetricsQueryService do dashboard precisa aceitar: 24 h + um passo antes do
 * início (aumento de contador) + o alinhamento do fim ao passo. Usar ao montar o serviço.
 */
export const DASHBOARD_QUERY_MAX_RANGE_MS = DASHBOARD_RANGES['24h'] + 3 * 60 * 60_000;

/** Métricas lidas pelo dashboard: todo o catálogo de banco (a cobertura precisa saber o que chegou); as do servidor (T-121) têm página própria. */
const DASHBOARD_METRICS: readonly MetricName[] = METRIC_CATALOG.filter(
  (m) => m.scope === 'instance',
).map((m) => m.name);

/** Precisam de todas as amostras: nas janelas longas valem as últimas 24 h (ver `readWindow`). */
const EXACT_METRICS: readonly MetricName[] = [
  'db_collector_up',
  'db_statement_executions',
  'db_statement_duration_ms',
  'db_statement_cpu_ms',
  'db_statement_logical_reads',
];
const COMPARED_METRICS: readonly MetricName[] = ['db_transactions_total', 'db_connections_total'];

export class InstanceDashboardService {
  private readonly cache = new Map<string, { until: number; value: Promise<InstanceDashboard> }>();

  constructor(private readonly deps: InstanceDashboardServiceDeps) {}

  async get(orgId: string, instanceId: string, range: DashboardRange): Promise<InstanceDashboard> {
    // RLS: banco de outra organização ou inexistente → 404 antes de qualquer leitura de métricas.
    const instance = await this.deps.instances.get(orgId, instanceId);
    return this.build(orgId, instance, range, { compare: true });
  }

  /**
   * Dashboard de um banco já lido sob RLS na organização (o painel global lista e chama aqui).
   * Cache curto por organização, banco e intervalo: a carga no VictoriaMetrics não cresce com o
   * número de usuários, IPs ou abas. Pedidos simultâneos dividem a mesma leitura; erro não fica
   * guardado. A permissão é conferida antes, a cada pedido.
   */
  async build(
    orgId: string,
    instance: DatabaseInstance,
    range: DashboardRange,
    /** `compare`: lê também o período anterior (só a página do banco usa). */
    opts: { compare?: boolean } = {},
  ): Promise<InstanceDashboard> {
    const key = `${orgId}|${instance.id}|${range}|${opts.compare ? 'c' : ''}`;
    const now = this.deps.clock.now().getTime();
    let hit = this.cache.get(key);
    if (!hit || hit.until <= now) {
      const entry = {
        until: now + DASHBOARD_CACHE_MS[range],
        value: this.compute(orgId, instance, range, opts.compare === true),
      };
      this.cache.delete(key);
      this.cache.set(key, entry);
      entry.value.catch(() => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      });
      if (this.cache.size > DASHBOARD_CACHE_MAX) {
        this.cache.delete(this.cache.keys().next().value!);
      }
      hit = entry;
    }
    // Nome, ambiente e intervalo vêm sempre do cadastro atual, não do cache.
    return { ...(await hit.value), instance };
  }

  private async compute(
    orgId: string,
    instance: DatabaseInstance,
    range: DashboardRange,
    compare: boolean,
  ): Promise<InstanceDashboard> {
    const instanceId = instance.id;
    const now = this.deps.clock.now();
    const b = makeBuckets(now.getTime(), DASHBOARD_RANGES[range], dashboardBuckets(range));
    const scope = { orgId, instanceId };
    const { metrics } = this.deps;
    const spanMs = b.stepMs * b.count;
    let raw: RawSeries[];
    let previous: RawSeries[];
    try {
      [raw, previous] = await Promise.all([
        readWindow(
          {
            raw: (q) => metrics.rawSeries(scope, q),
            sampled: (q) => metrics.sampledSeries(scope, q),
          },
          DASHBOARD_METRICS,
          EXACT_METRICS,
          b,
          now.getTime(),
        ),
        compare
          ? metrics.sampledSeries(scope, {
              metrics: COMPARED_METRICS,
              startMs: b.startMs - spanMs,
              endMs: b.startMs,
              stepMs: Math.max(60_000, b.stepMs / SAMPLES_PER_BUCKET),
            })
          : [],
      ]);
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
    const shifted = previous.map((s) => ({
      ...s,
      // −1 ms: o passo t traz a última amostra até t, que é do ponto que termina ali.
      samples: s.samples.map(({ t, v }) => ({ t: t + spanMs - 1, v })),
    }));
    return buildInstanceDashboard(instance, range, b, raw, now, shifted);
  }
}

export type InstanceFindingsCounts = GlobalDashboardInstance['findings'];

export interface GlobalDashboardServiceDeps {
  /** Bancos da organização, lidos sob RLS (InstancesService.listForOrg). */
  instances: { listForOrg(orgId: string): Promise<DatabaseInstance[]> };
  dashboard: Pick<InstanceDashboardService, 'build'>;
  clock: Clock;
  /** Achados não resolvidos por banco (FindingsService.countsByInstance), injetado pela API. */
  findingsByInstance(orgId: string): Promise<Map<string, InstanceFindingsCounts>>;
  /** Problemas do servidor, por agente: entram nos totais, não na linha de um banco (T-148). */
  findingsByServer(orgId: string): Promise<Map<string, InstanceFindingsCounts>>;
  /** Bancos consultados ao mesmo tempo no VictoriaMetrics. */
  concurrency?: number;
}

const emptyStat = (unit: MetricUnit): DashboardStat => ({
  current: null,
  first: null,
  unit,
  lastSampleAt: null,
});
const noFindings = (): InstanceFindingsCounts => ({
  open: 0,
  bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
});

/** Linha do painel global a partir do dashboard do banco (mesmas contas, sem duplicar). */
export function globalRow(
  instance: DatabaseInstance,
  d: InstanceDashboard | null,
  findings: InstanceFindingsCounts,
): GlobalDashboardInstance {
  if (!d) {
    return {
      instance,
      health: 'unknown',
      hasData: false,
      lastSampleAt: null,
      stats: {
        activeSessions: emptyStat('sessions'),
        blockedSessions: emptyStat('sessions'),
        connections: emptyStat('connections'),
        connectionsUsableMax: emptyStat('connections'),
        connectionUsage: emptyStat('ratio'),
        cpuUsage: emptyStat('ratio'),
      },
      collectorsFailing: 0,
      findings,
    };
  }
  const s = d.stats;
  const samples = [
    d.availability.lastSampleAt,
    ...Object.values(s).map((x) => ('lastSampleAt' in x ? x.lastSampleAt : null)),
  ].filter((x): x is string => !!x);
  return {
    instance,
    health: d.availability.up === null ? 'no_data' : d.availability.up ? 'up' : 'down',
    hasData: d.hasData,
    lastSampleAt: samples.sort().at(-1) ?? null,
    stats: {
      activeSessions: s.activeSessions,
      blockedSessions: s.blockedSessions,
      connections: s.connections,
      connectionsUsableMax: s.connectionsUsableMax,
      connectionUsage: s.connectionUsage,
      cpuUsage: s.cpuUsage,
    },
    collectorsFailing: d.collectors.filter((c) => c.up === false).length,
    findings,
  };
}

/**
 * Painel global (E10-04): todos os bancos da organização. Métricas só pelo MetricsQueryService
 * (via InstanceDashboardService, banco a banco, com o escopo da organização); achados pelo
 * FindingsService. VictoriaMetrics fora não derruba a página: o banco aparece como "unknown".
 */
export class GlobalDashboardService {
  constructor(private readonly deps: GlobalDashboardServiceDeps) {}

  async get(
    orgId: string,
    range: DashboardRange,
    filter: { instanceId?: string | undefined; environment?: InstanceEnvironment | undefined } = {},
  ): Promise<GlobalDashboard> {
    const [all, findings, serverFindings] = await Promise.all([
      this.deps.instances.listForOrg(orgId),
      this.deps.findingsByInstance(orgId),
      this.deps.findingsByServer(orgId),
    ]);
    // Filtro sobre a lista da própria organização (RLS): id de fora simplesmente não casa.
    const instances = all.filter(
      (i) =>
        (!filter.instanceId || i.id === filter.instanceId) &&
        (!filter.environment || i.environment === filter.environment),
    );
    let metricsAvailable = true;
    const rows: GlobalDashboardInstance[] = new Array(instances.length);
    const limit = Math.max(1, this.deps.concurrency ?? 4);
    let next = 0;
    const worker = async () => {
      while (next < instances.length) {
        const i = next++;
        const instance = instances[i]!;
        let d: InstanceDashboard | null = null;
        try {
          d = await this.deps.dashboard.build(orgId, instance, range);
        } catch (err) {
          if (!(isAppError(err) && err.code === ErrorCodes.METRICS_UNAVAILABLE)) throw err;
          metricsAvailable = false;
        }
        rows[i] = globalRow(instance, d, findings.get(instance.id) ?? noFindings());
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, instances.length) }, worker));

    const byHealth: Record<InstanceHealth, number> = { up: 0, down: 0, no_data: 0, unknown: 0 };
    const bySeverity = noFindings().bySeverity;
    let findingsOpen = 0;
    const addFindings = (c: InstanceFindingsCounts) => {
      findingsOpen += c.open;
      for (const k of Object.keys(bySeverity) as (keyof typeof bySeverity)[]) {
        bySeverity[k] += c.bySeverity[k];
      }
    };
    for (const r of rows) {
      byHealth[r.health] += 1;
      addFindings(r.findings);
    }
    for (const agentId of new Set(instances.map((i) => i.agentId))) {
      const c = serverFindings.get(agentId);
      if (c) addFindings(c);
    }
    return {
      range,
      filters: {
        instanceId: filter.instanceId ?? null,
        environment: filter.environment ?? null,
      },
      options: all.map((i) => ({
        id: i.id,
        name: i.name,
        engine: i.engine,
        environment: i.environment,
      })),
      generatedAt: this.deps.clock.now().toISOString(),
      metricsAvailable,
      totals: { instances: rows.length, byHealth, findingsOpen, findingsBySeverity: bySeverity },
      instances: rows,
    };
  }
}
