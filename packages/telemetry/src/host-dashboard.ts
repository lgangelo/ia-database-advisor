import {
  type AgentSummary,
  DASHBOARD_RANGES,
  dashboardBuckets,
  type DashboardRange,
  type DashboardSeries,
  ErrorCodes,
  HOST_METRICS_SUPPORTED_OS,
  type HostDashboard,
  type HostFilesystem,
  type HostSupportStatus,
  METRIC_CATALOG,
  type MetricName,
  type MetricUnit,
} from '@advisor/contracts';
import { AppError, type Clock, isAppError } from '@advisor/core';
import {
  type Buckets,
  counterRateBuckets,
  gaugeBuckets,
  heldBuckets,
  groupBy,
  latestValue,
  makeBuckets,
  points,
  statOf,
} from './dashboard';
import type { MetricsQueryService, RawSeries } from './query.service';
import { readWindow } from './window';

/**
 * Página do servidor (E09-25, D-22, T-121). Lê só pelo `MetricsQueryService.hostRawSeries`
 * (agente conferido sob RLS). Mesmas contas do dashboard do banco; sem dado → null.
 * Nenhuma regra de diagnóstico nem limiar aqui: só números.
 */

const HOST_METRICS: readonly MetricName[] = METRIC_CATALOG.filter((m) => m.scope === 'host').map(
  (m) => m.name,
);

/** Por segundo (padrão) ou por ms (factor = 1). */
const rateOf = (series: readonly RawSeries[], b: Buckets, factor = 1000) =>
  counterRateBuckets(series, b).map((v) => (v === null ? null : v * factor));

function seriesOf(
  key: string,
  label: string,
  unit: MetricUnit,
  b: Buckets,
  values: readonly (number | null)[],
): DashboardSeries {
  return { key, label, unit, points: points(b, values) };
}

/** Uma série por valor do rótulo (disco, interface), em ordem alfabética. */
function perLabel(
  raw: readonly RawSeries[],
  label: string,
  b: Buckets,
  make: (key: string, group: RawSeries[]) => DashboardSeries[],
): DashboardSeries[] {
  return [...groupBy(raw, label)]
    .sort(([a], [c]) => a.localeCompare(c))
    .flatMap(([key, group]) => make(key || '(sem nome)', group));
}

export function buildHostDashboard(
  agent: AgentSummary,
  range: DashboardRange,
  b: Buckets,
  raw: readonly RawSeries[],
  now: Date,
  allowed: boolean,
): HostDashboard {
  const of = (name: MetricName) => raw.filter((s) => s.metric === name);
  const gauge = (name: MetricName) => gaugeBuckets(of(name), b);
  const drawn = (name: MetricName) => heldBuckets(of(name), b, 'mean');

  const memTotal = drawn('host_memory_total_bytes');
  const memAvail = drawn('host_memory_available_bytes');
  const memUsed = memTotal.map((t, i) =>
    t === null || memAvail[i] == null ? null : t - memAvail[i]!,
  );
  // Números do topo: último valor medido, não a média do ponto.
  const lastTotal = gauge('host_memory_total_bytes');
  const lastAvail = gauge('host_memory_available_bytes');
  const memUsage = lastTotal.map((t, i) =>
    t === null || !t || lastAvail[i] == null ? null : 1 - lastAvail[i]! / t,
  );
  const memSeries = [...of('host_memory_total_bytes'), ...of('host_memory_available_bytes')];
  const swapUsed = drawn('host_swap_used_bytes');

  // Sistemas de arquivos: valor mais recente de cada montagem.
  const size = groupBy(of('host_filesystem_size_bytes'), 'mount');
  const avail = groupBy(of('host_filesystem_available_bytes'), 'mount');
  const filesystems: HostFilesystem[] = [...new Set([...size.keys(), ...avail.keys()])]
    .map((mount) => {
      const s = latestValue(size.get(mount) ?? []);
      const a = latestValue(avail.get(mount) ?? []);
      const t = Math.max(s?.t ?? -Infinity, a?.t ?? -Infinity);
      return {
        mount,
        sizeBytes: s?.v ?? null,
        availableBytes: a?.v ?? null,
        usedRatio: s && a && s.v > 0 ? Math.min(1, Math.max(0, 1 - a.v / s.v)) : null,
        lastSampleAt: Number.isFinite(t) ? new Date(t).toISOString() : null,
      };
    })
    .sort((x, y) => (y.usedRatio ?? -1) - (x.usedRatio ?? -1) || x.mount.localeCompare(y.mount));

  let last = -Infinity;
  for (const s of raw) for (const { t } of s.samples) if (t >= b.startMs && t > last) last = t;
  const hasData = Number.isFinite(last);
  const status: HostSupportStatus = !allowed
    ? 'feature_disabled'
    : hasData
      ? 'ok'
      : !(HOST_METRICS_SUPPORTED_OS as readonly string[]).includes(agent.os)
        ? 'os_not_supported'
        : 'no_data';

  return {
    agent,
    status,
    range: { key: range, startMs: b.startMs, endMs: b.endMs, stepMs: b.stepMs },
    generatedAt: now.toISOString(),
    lastSampleAt: hasData ? new Date(last).toISOString() : null,
    stats: {
      cpuUsage: statOf(gauge('host_cpu_usage_ratio'), 'ratio', of('host_cpu_usage_ratio')),
      cpuIowait: statOf(gauge('host_cpu_iowait_ratio'), 'ratio', of('host_cpu_iowait_ratio')),
      load1: statOf(gauge('host_load1'), 'count', of('host_load1')),
      cpuCount: statOf(gauge('host_cpu_count'), 'count', of('host_cpu_count')),
      memoryTotal: statOf(lastTotal, 'bytes', of('host_memory_total_bytes')),
      memoryAvailable: statOf(lastAvail, 'bytes', of('host_memory_available_bytes')),
      memoryUsage: statOf(memUsage, 'ratio', memSeries),
      swapTotal: statOf(gauge('host_swap_total_bytes'), 'bytes', of('host_swap_total_bytes')),
      swapUsed: statOf(gauge('host_swap_used_bytes'), 'bytes', of('host_swap_used_bytes')),
      uptime: statOf(gauge('host_uptime_ms'), 'ms', of('host_uptime_ms')),
    },
    series: {
      cpu: [
        seriesOf('cpu', 'Uso de CPU', 'ratio', b, drawn('host_cpu_usage_ratio')),
        seriesOf('iowait', 'Espera por disco (iowait)', 'ratio', b, drawn('host_cpu_iowait_ratio')),
      ],
      load: [
        seriesOf('load1', 'Carga (1 min)', 'count', b, drawn('host_load1')),
        seriesOf('cpus', 'CPUs', 'count', b, drawn('host_cpu_count')),
      ],
      memory: [
        seriesOf('memory_used', 'Memória usada', 'bytes', b, memUsed),
        seriesOf('swap_used', 'Memória em disco (swap)', 'bytes', b, swapUsed),
      ],
      diskThroughput: [
        ...perLabel(of('host_disk_read_bytes_total'), 'device', b, (d, g) => [
          seriesOf(`read:${d}`, `${d} · leitura`, 'bytes', b, rateOf(g, b)),
        ]),
        ...perLabel(of('host_disk_written_bytes_total'), 'device', b, (d, g) => [
          seriesOf(`write:${d}`, `${d} · escrita`, 'bytes', b, rateOf(g, b)),
        ]),
      ],
      diskBusy: perLabel(of('host_disk_busy_ms_total'), 'device', b, (d, g) => [
        seriesOf(
          `busy:${d}`,
          d,
          'ratio',
          b,
          // ms ocupados no intervalo ÷ ms do intervalo; o contador pode passar de 1 com fila.
          rateOf(g, b, 1).map((v) => (v === null ? null : Math.min(1, v))),
        ),
      ]),
      network: [
        ...perLabel(of('host_network_received_bytes_total'), 'interface', b, (n, g) => [
          seriesOf(`rx:${n}`, `${n} · recebidos`, 'bytes', b, rateOf(g, b)),
        ]),
        ...perLabel(of('host_network_sent_bytes_total'), 'interface', b, (n, g) => [
          seriesOf(`tx:${n}`, `${n} · enviados`, 'bytes', b, rateOf(g, b)),
        ]),
      ],
    },
    filesystems,
  };
}

export interface HostDashboardServiceDeps {
  /** Agente lido sob RLS (AgentsService.get): outra organização → 404. */
  agents: { get(orgId: string, agentId: string): Promise<AgentSummary> };
  metrics: Pick<MetricsQueryService, 'hostRawSeries' | 'hostSampledSeries'>;
  /** Recurso `host_metrics.collect` (Entitlements). */
  isEnabled(orgId: string): Promise<boolean>;
  clock: Clock;
}

const CACHE_MS: Record<DashboardRange, number> = {
  '15m': 15_000,
  '1h': 15_000,
  '6h': 30_000,
  '24h': 60_000,
  '7d': 5 * 60_000,
  '30d': 10 * 60_000,
};
const CACHE_MAX = 500;

export class HostDashboardService {
  private readonly cache = new Map<string, { until: number; value: Promise<RawSeries[]> }>();

  constructor(private readonly deps: HostDashboardServiceDeps) {}

  async get(orgId: string, agentId: string, range: DashboardRange): Promise<HostDashboard> {
    // RLS: agente de outra organização ou inexistente → 404 antes de qualquer leitura.
    const agent = await this.deps.agents.get(orgId, agentId);
    const allowed = await this.deps.isEnabled(orgId);
    const now = this.deps.clock.now();
    const b = makeBuckets(now.getTime(), DASHBOARD_RANGES[range], dashboardBuckets(range));
    // Sem o recurso, nada é lido (a página explica). Histórico de quando estava liberado fica no VM.
    const raw = allowed ? await this.read(orgId, agentId, range, b) : [];
    return buildHostDashboard(agent, range, b, raw, now, allowed);
  }

  private read(orgId: string, agentId: string, range: DashboardRange, b: Buckets) {
    const key = `${orgId}|${agentId}|${range}|${b.endMs}`;
    const now = this.deps.clock.now().getTime();
    const { metrics } = this.deps;
    let hit = this.cache.get(key);
    if (!hit || hit.until <= now) {
      const entry = {
        until: now + CACHE_MS[range],
        value: readWindow(
          {
            raw: (q) => metrics.hostRawSeries({ orgId, agentId }, q),
            sampled: (q) => metrics.hostSampledSeries({ orgId, agentId }, q),
          },
          HOST_METRICS,
          [],
          b,
          now,
        ).catch((err: unknown) => {
          if (isAppError(err)) throw err;
          throw new AppError(
            'unavailable',
            ErrorCodes.METRICS_UNAVAILABLE,
            'As métricas estão indisponíveis no momento. Tente de novo em instantes.',
            undefined,
            { cause: err },
          );
        }),
      };
      this.cache.set(key, entry);
      entry.value.catch(() => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      });
      if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
      hit = entry;
    }
    return hit.value;
  }
}
