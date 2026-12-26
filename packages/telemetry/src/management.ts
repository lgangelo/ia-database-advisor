import {
  type AgentSummary,
  type DatabaseInstance,
  ErrorCodes,
  type FindingSummary,
  type InstanceEnvironment,
  type ManagementDayState,
  type ManagementDisk,
  type ManagementOverview,
  type ManagementPeriod,
  type ManagementSystem,
  type MetricName,
} from '@advisor/contracts';
import { type Clock, isAppError } from '@advisor/core';
import type { MetricsQueryService, RawSeries } from './query.service';
import { backupStatus } from './usage';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const PERIOD_DAYS: Record<ManagementPeriod, number> = { '7d': 7, '30d': 30 };
/** Menos que isso é pouco para dizer quando um disco enche. */
const MIN_FORECAST_SPAN = 3 * DAY;
/** Previsão além de um ano não ajuda a decidir nada. */
const MAX_FORECAST = 365 * DAY;
const CACHE_MS = 60_000;
const MAX_CACHED = 200;
const FS_METRICS: readonly MetricName[] = [
  'host_filesystem_size_bytes',
  'host_filesystem_available_bytes',
];
/** O que `backupStatus` lê. */
export const BACKUP_METRICS: readonly MetricName[] = [
  'db_backup_age_ms',
  'db_backup_recorded',
  'db_backup_log_age_ms',
  'db_backup_interval_ms',
  'db_backup_last_run_ok',
  'db_backup_kind_interval_ms',
];

export interface ManagementServiceDeps {
  instances: { listForOrg(orgId: string): Promise<DatabaseInstance[]> };
  agents: { list(orgId: string): Promise<AgentSummary[]> };
  /** Achados que estiveram abertos em algum momento desde `sinceMs` (FindingsService.history). */
  findings(orgId: string, sinceMs: number): Promise<FindingSummary[]>;
  metrics: MetricsQueryService;
  hostMetricsEnabled(orgId: string): Promise<boolean>;
  clock: Clock;
}

/** Métricas fora do ar não derrubam a página; erro nosso (consulta inválida) aparece. */
function tolerate(err: unknown) {
  if (isAppError(err) && err.code !== ErrorCodes.NOT_FOUND) throw err;
}

type Interval = readonly [number, number];

/** Duração da união: dois problemas ao mesmo tempo contam uma vez. */
export function unionMs(intervals: readonly Interval[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

const intervalOf = (f: FindingSummary, nowMs: number): Interval => [
  Date.parse(f.firstSeenAt),
  f.resolvedAt ? Date.parse(f.resolvedAt) : nowMs,
];
const clip = (list: readonly Interval[], from: number, to: number): Interval[] =>
  list.map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const).filter(([a, b]) => b > a);

const isSerious = (f: FindingSummary) => f.severity === 'CRITICAL' || f.severity === 'HIGH';
const isIssue = (f: FindingSummary) => isSerious(f) || f.severity === 'MEDIUM';
const isDown = (f: FindingSummary) => f.ruleId === 'DB-001' && f.subject === 'instance';

/** Pior situação de cada trecho de 24 h. */
export function dayStates(
  findings: readonly FindingSummary[],
  up: readonly RawSeries[],
  startMs: number,
  days: number,
  nowMs: number,
): ManagementDayState[] {
  const times = up.flatMap((s) => s.samples.map((p) => p.t));
  const open = findings.map((f) => ({ f, at: intervalOf(f, nowMs) }));
  return Array.from({ length: days }, (_, i) => {
    const from = startMs + i * DAY;
    const to = from + DAY;
    const here = open.filter(({ at }) => at[0] < to && at[1] > from).map(({ f }) => f);
    if (here.some(isDown)) return 'down';
    if (here.some(isSerious)) return 'problem';
    if (here.some(isIssue)) return 'attention';
    return times.some((t) => t > from && t <= to) ? 'ok' : 'no_data';
  });
}

/** Soma dos bancos em cada trecho, repetindo a última medida; null antes da primeira. */
export function storageByDay(
  series: readonly RawSeries[],
  startMs: number,
  days: number,
): (number | null)[] {
  return Array.from({ length: days }, (_, i) => {
    const end = startMs + (i + 1) * DAY;
    let sum: number | null = null;
    for (const s of series) {
      let last: number | null = null;
      for (const p of s.samples) if (p.t <= end && p.t > end - 2 * DAY) last = p.v;
      if (last !== null) sum = (sum ?? 0) + last;
    }
    return sum;
  });
}

/** Uso de cada disco e, com 3 dias ou mais de medida crescendo, quando enche nesse ritmo. */
export function diskForecast(
  agent: Pick<AgentSummary, 'id' | 'name'>,
  raw: readonly RawSeries[],
  nowMs: number,
): ManagementDisk[] {
  const pick = (metric: MetricName, mount: string) =>
    raw
      .filter((s) => s.metric === metric && s.labels.mount === mount)
      .flatMap((s) => s.samples)
      .sort((a, b) => a.t - b.t);
  const mounts = new Set(raw.map((s) => s.labels.mount ?? '').filter(Boolean));
  return [...mounts].flatMap((mount) => {
    const size = pick('host_filesystem_size_bytes', mount);
    const free = pick('host_filesystem_available_bytes', mount);
    const [s, f] = [size.at(-1), free.at(-1)];
    // Disco sem medida recente pode nem existir mais.
    if (!s || !f || s.v <= 0 || nowMs - f.t > DAY) return [];
    // Disco aumentado no meio do período: o ritmo só vale a partir do tamanho atual.
    const since = size.filter((p) => p.v !== s.v).at(-1)?.t ?? -Infinity;
    const first = free.find((p) => p.t > since)!;
    const span = f.t - first.t;
    const perMs = span >= MIN_FORECAST_SPAN ? (first.v - f.v) / span : 0;
    const fullInMs = perMs > 0 ? f.v / perMs : null;
    return [
      {
        agentId: agent.id,
        agentName: agent.name,
        mount,
        sizeBytes: s.v,
        usedBytes: Math.max(0, s.v - f.v),
        fullInMs: fullInMs !== null && fullInMs <= MAX_FORECAST ? fullInMs : null,
      },
    ];
  });
}

const perDay = (times: readonly number[], startMs: number, days: number) => {
  const out: number[] = new Array(days).fill(0);
  for (const t of times) {
    const i = Math.floor((t - startMs) / DAY);
    if (i >= 0 && i < days) out[i]! += 1;
  }
  return out;
};

const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, INFO: 4 } as const;

interface Collected {
  up: RawSeries[];
  size: RawSeries[];
  backup: RawSeries[];
}
interface Snapshot {
  nowMs: number;
  instances: DatabaseInstance[];
  findings: FindingSummary[];
  metrics: Map<string, Collected | null>;
  disks: ManagementDisk[];
  hostFailed: boolean;
}

/**
 * Leitura por organização, com cache curto: o filtro é aplicado depois, sobre a mesma leitura. O
 * acesso é conferido antes, a cada pedido (TenantGuard), e cada consulta de métrica leva o escopo
 * da organização e do banco.
 */
export class ManagementService {
  private readonly cache = new Map<string, { until: number; value: Promise<Snapshot> }>();
  constructor(private readonly deps: ManagementServiceDeps) {}

  async get(
    orgId: string,
    period: ManagementPeriod,
    filter: { instanceId?: string | undefined; environment?: InstanceEnvironment | undefined } = {},
  ): Promise<ManagementOverview> {
    const key = `${orgId}|${period}`;
    const at = this.deps.clock.now().getTime();
    let hit = this.cache.get(key);
    if (!hit || hit.until <= at) {
      const entry = { until: at + CACHE_MS, value: this.read(orgId, period) };
      entry.value.catch(() => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      });
      this.cache.set(key, entry);
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
      hit = entry;
    }
    return buildManagement(await hit.value, period, filter);
  }

  private async read(orgId: string, period: ManagementPeriod): Promise<Snapshot> {
    const nowMs = this.deps.clock.now().getTime();
    const days = PERIOD_DAYS[period];
    const startMs = nowMs - days * DAY;
    const { metrics } = this.deps;
    const [instances, findings, agents, hostEnabled] = await Promise.all([
      this.deps.instances.listForOrg(orgId),
      this.deps.findings(orgId, startMs - days * DAY),
      this.deps.agents.list(orgId),
      this.deps.hostMetricsEnabled(orgId),
    ]);
    const out: Snapshot = {
      nowMs,
      instances,
      findings,
      metrics: new Map(),
      disks: [],
      hostFailed: false,
    };
    const jobs: (() => Promise<void>)[] = instances.map((i) => async () => {
      const scope = { orgId, instanceId: i.id };
      const window = { startMs, endMs: nowMs };
      try {
        const [up, size, backup] = await Promise.all([
          metrics.sampledSeries(scope, { metrics: ['db_up'], ...window, stepMs: HOUR }),
          metrics.sampledSeries(scope, {
            metrics: ['db_database_size_bytes'],
            ...window,
            stepMs: 6 * HOUR,
          }),
          metrics.rawSeries(scope, {
            metrics: BACKUP_METRICS,
            startMs: nowMs - 2 * HOUR,
            endMs: nowMs,
          }),
        ]);
        out.metrics.set(i.id, { up, size, backup });
      } catch (err) {
        tolerate(err);
        out.metrics.set(i.id, null);
      }
    });
    if (hostEnabled) {
      for (const a of agents.filter((x) => x.os === 'linux' && x.status !== 'revoked')) {
        jobs.push(async () => {
          try {
            const raw = await metrics.hostSampledSeries(
              { orgId, agentId: a.id },
              { metrics: FS_METRICS, startMs, endMs: nowMs, stepMs: 6 * HOUR },
            );
            out.disks.push(...diskForecast(a, raw, nowMs));
          } catch (err) {
            tolerate(err);
            out.hostFailed = true;
          }
        });
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) await jobs[next++]!();
    };
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker));
    return out;
  }
}

export function buildManagement(
  snap: Snapshot,
  period: ManagementPeriod,
  filter: { instanceId?: string | undefined; environment?: InstanceEnvironment | undefined },
): ManagementOverview {
  const { nowMs } = snap;
  const days = PERIOD_DAYS[period];
  const startMs = nowMs - days * DAY;
  const beforeMs = startMs - days * DAY;
  const instances = snap.instances.filter(
    (i) =>
      (!filter.instanceId || i.id === filter.instanceId) &&
      (!filter.environment || i.environment === filter.environment),
  );
  const ids = new Set(instances.map((i) => i.id));
  // Silenciado pelo usuário não é problema em nenhuma tela.
  const servers = new Set(instances.map((i) => i.agentId));
  const findings = snap.findings.filter(
    (f) =>
      (f.server ? servers.has(f.server.agentId) : ids.has(f.instanceId)) &&
      f.status !== 'SUPPRESSED',
  );
  // Problema do servidor conta nos totais, mas não vira tempo ruim de um banco só (T-148).
  const ofBank = (id: string) => findings.filter((f) => f.instanceId === id && !f.server);
  const serious = (id: string, only: (f: FindingSummary) => boolean) =>
    ofBank(id)
      .filter(only)
      .map((f) => intervalOf(f, nowMs));

  const systems: ManagementSystem[] = instances.map((i) => {
    const m = snap.metrics.get(i.id) ?? null;
    const own = ofBank(i.id);
    const sizes = m ? storageByDay(m.size, startMs, days) : [];
    const backups = m ? backupStatus(m.backup, nowMs) : [];
    return {
      id: i.id,
      name: i.name,
      engine: i.engine,
      environment: i.environment,
      days: dayStates(own, m?.up ?? [], startMs, days, nowMs),
      affectedMs: unionMs(clip(serious(i.id, isSerious), startMs, nowMs)),
      downMs: unionMs(clip(serious(i.id, isDown), startMs, nowMs)),
      sizeBytes: sizes.at(-1) ?? null,
      backups: backups.length ? backups : null,
    };
  });

  const issues = findings.filter(isIssue);
  const opened = issues.map((f) => Date.parse(f.firstSeenAt));
  const resolved = issues.filter((f) => f.resolvedAt);
  const resolvedAt = resolved.map((f) => Date.parse(f.resolvedAt!));
  const between = (list: readonly number[], a: number, b: number) =>
    list.filter((t) => t >= a && t < b).length;
  const durations = resolved
    .filter((f) => Date.parse(f.resolvedAt!) >= startMs)
    .map((f) => Date.parse(f.resolvedAt!) - Date.parse(f.firstSeenAt));
  // Sem monitoramento desde o começo do período anterior, a comparação diria que "piorou".
  const comparable =
    instances.length > 0 && instances.every((i) => Date.parse(i.createdAt) <= beforeMs);

  const series = instances.flatMap((i) => snap.metrics.get(i.id)?.size ?? []);
  return {
    period,
    startMs,
    endMs: nowMs,
    generatedAt: new Date(nowMs).toISOString(),
    metricsAvailable: !snap.hostFailed && instances.every((i) => snap.metrics.get(i.id) !== null),
    systems,
    urgent: findings
      .filter((f) => isSerious(f) && f.status !== 'RESOLVED')
      .sort(
        (a, b) =>
          SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
          a.firstSeenAt.localeCompare(b.firstSeenAt),
      )
      .slice(0, 20),
    problems: {
      opened: perDay(opened, startMs, days),
      resolved: perDay(resolvedAt, startMs, days),
      meanResolveMs: durations.length
        ? durations.reduce((a, b) => a + b, 0) / durations.length
        : null,
      previous: comparable
        ? {
            opened: between(opened, beforeMs, startMs),
            resolved: between(resolvedAt, beforeMs, startMs),
            affectedMs: instances.reduce(
              (n, i) => n + unionMs(clip(serious(i.id, isSerious), beforeMs, startMs)),
              0,
            ),
          }
        : null,
    },
    storage: storageByDay(series, startMs, days).map((v, i) => [startMs + (i + 1) * DAY, v]),
    // Com filtro de banco ou ambiente, só os discos dos servidores desses bancos.
    disks: snap.disks
      .filter(
        (d) =>
          (!filter.instanceId && !filter.environment) ||
          instances.some((i) => i.agentId === d.agentId),
      )
      .sort(
        (a, b) =>
          (a.fullInMs ?? Infinity) - (b.fullInMs ?? Infinity) ||
          b.usedBytes / b.sizeBytes - a.usedBytes / a.sizeBytes,
      ),
  };
}
