import {
  type BackupHistory,
  type BackupKind,
  backupKindSchema,
  type DashboardSeries,
  type InstanceDashboard,
  type MetricName,
  routineCondition,
  routineRank,
  type RoutineStatus,
  type StandbyStatus,
} from '@advisor/contracts';
import { type Buckets, groupBy, heldBuckets, latestValue, points } from './dashboard';
import type { RawSeries } from './query.service';
import { BACKUP_FRESH_MS } from './usage';

/**
 * Continuidade (T-171, T-172): backup por tipo, bancos de reserva e rotinas agendadas. Tudo vem da
 * última coleta: o que não está nela (rotina removida, banco de reserva desligado) não aparece. Sem
 * coleta recente → null ("não verificado"), nunca uma lista vazia que pareça "está tudo bem".
 */

/** Séries da métrica que estavam na última coleta, com o instante dela; null se ela já é velha. */
function lastCollection(raw: readonly RawSeries[], metric: MetricName, nowMs: number) {
  const series = raw.filter((s) => s.metric === metric && s.samples.length > 0);
  const at = latestValue(series)?.t;
  if (at === undefined || nowMs - at > BACKUP_FRESH_MS) return null;
  return { at, series: series.filter((s) => latestValue([s])!.t === at) };
}

/** Leitor das outras métricas da mesma coleta e do mesmo objeto. */
function reader(raw: readonly RawSeries[], at: number) {
  const values = new Map<string, number>();
  const key = (metric: string, labels: Record<string, string | undefined>) =>
    JSON.stringify([
      metric,
      ...['database', 'kind', 'standby', 'routine'].map((l) => labels[l] ?? ''),
    ]);
  for (const s of raw) {
    const p = latestValue([s]);
    if (p?.t === at) values.set(key(s.metric, s.labels), p.v);
  }
  return (metric: MetricName, labels: Record<string, string | undefined>) =>
    values.get(key(metric, labels)) ?? null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const bool = (v: number | null) => (v === null ? null : v === 1);

export function backupHistory(raw: readonly RawSeries[], nowMs: number): BackupHistory[] {
  const last = lastCollection(raw, 'db_backup_kind_age_ms', nowMs);
  if (!last) return [];
  const read = reader(raw, last.at);
  return [...groupBy(last.series, 'database')]
    .map(([database, group]) => ({
      database,
      failures24h: read('db_backup_failures', { database }),
      kinds: backupKindSchema.options.flatMap((kind: BackupKind) => {
        const own = group.find((s) => s.labels.kind === kind);
        if (!own) return [];
        const end = last.at - latestValue([own])!.v;
        const durationMs = read('db_backup_kind_duration_ms', { database, kind });
        return [
          {
            kind,
            startedAt: durationMs === null ? null : iso(end - durationMs),
            finishedAt: iso(end),
            durationMs,
            intervalMs: read('db_backup_kind_interval_ms', { database, kind }),
          },
        ];
      }),
    }))
    .sort((x, y) => x.database.localeCompare(y.database));
}

export function standbyStatus(raw: readonly RawSeries[], nowMs: number): StandbyStatus[] | null {
  const last = lastCollection(raw, 'db_standby_count', nowMs);
  if (!last) return null;
  const read = reader(raw, last.at);
  const names = new Set(
    raw
      .filter((s) => s.labels.standby && latestValue([s])?.t === last.at)
      .map((s) => s.labels.standby!),
  );
  const elapsed = Math.max(0, nowMs - last.at);
  const items = [...names].sort().map((name) => {
    const at = { standby: name };
    const lag = read('db_standby_lag_ms', at);
    const sync = read('db_standby_sync_age_ms', at);
    return {
      name,
      // Até a próxima coleta nada garante que ele andou: a defasagem é a medida, sem somar a espera.
      lagMs: lag,
      appliedUntil: lag === null ? null : iso(last.at - lag),
      lastSyncAt: sync === null ? null : iso(nowMs - elapsed - sync),
      intervalMs: read('db_standby_interval_ms', at),
      plannedDelayMs: read('db_standby_planned_delay_ms', at),
      destinationOk: bool(read('db_standby_destination_ok', at)),
    };
  });
  // Consultado e existe, mas sem nenhuma medida dele: não é o mesmo que "não há".
  return items.length === 0 && latestValue(last.series)!.v > 0 ? null : items;
}

export function routineStatus(
  raw: readonly RawSeries[],
  nowMs: number,
): InstanceDashboard['routines'] {
  const last = lastCollection(raw, 'db_routine_count', nowMs);
  if (!last) return null;
  const read = reader(raw, last.at);
  const items: RoutineStatus[] = raw
    .filter((s) => s.metric === 'db_routine_state' && latestValue([s])?.t === last.at)
    .map((s) => {
      const at = { database: s.labels.database, routine: s.labels.routine };
      const age = read('db_routine_last_run_age_ms', at);
      const next = read('db_routine_next_run_ms', at);
      return {
        database: at.database ?? '',
        name: at.routine ?? '',
        state: latestValue([s])!.v,
        lastRunAt: age === null ? null : iso(last.at - age),
        lastRunOk: bool(read('db_routine_last_run_ok', at)),
        durationMs: read('db_routine_duration_ms', at),
        nextRunAt: next === null ? null : iso(last.at + next),
        delayMs: read('db_routine_delay_ms', at),
        intervalMs: read('db_routine_interval_ms', at),
        failures24h: read('db_routine_failures', at),
      };
    });
  const rank = (r: RoutineStatus) => routineRank(routineCondition(r));
  items.sort(
    (x, y) =>
      rank(x) - rank(y) ||
      x.database.localeCompare(y.database) ||
      x.name.localeCompare(y.name, 'pt-BR', { numeric: true }),
  );
  return { total: last.series.reduce((n, s) => n + latestValue([s])!.v, 0), items };
}

export function standbyLag(series: readonly RawSeries[], b: Buckets): DashboardSeries[] {
  return [...groupBy(series, 'standby')]
    .sort(([x], [y]) => x.localeCompare(y))
    .map(([name, g]) => ({
      key: `standby:${name}`,
      label: name,
      unit: 'ms' as const,
      points: points(b, heldBuckets(g, b, 'peak')),
    }))
    .filter((s) => s.points.some(([, v]) => v !== null));
}

/**
 * Métricas que este banco não tem como mandar: sem banco de reserva não há defasagem, sem rotina não há
 * execução, e parte do detalhe só existe com histórico. Não contam como falta de coleta.
 */
export function notApplicable(raw: readonly RawSeries[]): ReadonlySet<MetricName> {
  const last = (m: MetricName) => latestValue(raw.filter((s) => s.metric === m));
  const total = (m: MetricName) => {
    const all = raw.filter((s) => s.metric === m && s.samples.length > 0);
    return all.length ? all.reduce((n, s) => n + latestValue([s])!.v, 0) : null;
  };
  const out = new Set<MetricName>();
  const skip = (prefix: string) => {
    for (const m of DETAIL_METRICS) if (m.startsWith(prefix)) out.add(m);
  };
  if (last('db_standby_count')) skip('db_standby_');
  if (total('db_routine_count') !== null) skip('db_routine_');
  // Só o RMAN manda esta: a rotina por script e o SQL Server seguem como antes.
  if (last('db_backup_failures')) skip('db_backup_');
  return out;
}

/** Só existem quando há o que medir (métrica principal de cada grupo fica de fora desta lista). */
const DETAIL_METRICS: readonly MetricName[] = [
  'db_backup_log_age_ms',
  'db_backup_interval_ms',
  'db_backup_last_run_ok',
  'db_backup_kind_age_ms',
  'db_backup_kind_duration_ms',
  'db_backup_kind_interval_ms',
  'db_backup_failures',
  'db_standby_lag_ms',
  'db_standby_sync_age_ms',
  'db_standby_interval_ms',
  'db_standby_planned_delay_ms',
  'db_standby_destination_ok',
  'db_routine_state',
  'db_routine_last_run_age_ms',
  'db_routine_last_run_ok',
  'db_routine_duration_ms',
  'db_routine_next_run_ms',
  'db_routine_delay_ms',
  'db_routine_interval_ms',
  'db_routine_failures',
];
