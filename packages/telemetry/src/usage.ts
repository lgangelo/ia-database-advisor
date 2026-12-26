import type {
  BackupStatus,
  DashboardSeries,
  DatabaseState,
  InstanceDashboard,
  MetricName,
  StatementUsage,
  TableUsage,
} from '@advisor/contracts';
import {
  type Buckets,
  counterIncreaseBuckets,
  groupBy,
  heldBuckets,
  latestValue,
  points,
} from './dashboard';
import type { RawSeries } from './query.service';

const TOP_STATEMENTS = 10;
const TOP_TABLES = 30;
const TOP_SIZES = 3;

const objectKey = (database: string, name: string) => JSON.stringify([database, name]);

/**
 * Consultas que mais somaram tempo desde `sinceMs`. Cada coleta traz a média e o número de execuções
 * do intervalo: o total é a soma dos produtos, casando as duas métricas pelo horário.
 */
export function statementUsage(raw: readonly RawSeries[], sinceMs: number): StatementUsage[] {
  const at = (metric: MetricName) => {
    const out = new Map<string, Map<number, number>>();
    for (const s of raw) {
      if (s.metric !== metric || !s.labels.query_id) continue;
      const key = objectKey(s.labels.database ?? '', s.labels.query_id);
      const m = out.get(key) ?? new Map<number, number>();
      for (const { t, v } of s.samples) if (t >= sinceMs) m.set(t, v);
      out.set(key, m);
    }
    return out;
  };
  const durations = at('db_statement_duration_ms');
  const reads = at('db_statement_logical_reads');
  const all: Omit<StatementUsage, 'share'>[] = [];
  for (const [key, runs] of at('db_statement_executions')) {
    let executions = 0;
    let totalMs = 0;
    let totalReads = 0;
    let readRuns = 0;
    for (const [t, n] of runs) {
      const ms = durations.get(key)?.get(t);
      if (ms === undefined || n <= 0) continue;
      executions += n;
      totalMs += n * ms;
      const r = reads.get(key)?.get(t);
      if (r !== undefined) {
        totalReads += n * r;
        readRuns += n;
      }
    }
    if (!executions) continue;
    const [database, queryId] = JSON.parse(key) as [string, string];
    all.push({
      database,
      queryId,
      executions,
      totalMs,
      avgMs: totalMs / executions,
      avgReads: readRuns ? totalReads / readRuns : null,
    });
  }
  const sum = all.reduce((n, s) => n + s.totalMs, 0);
  return all
    .sort((x, y) => y.totalMs - x.totalMs || x.queryId.localeCompare(y.queryId))
    .slice(0, TOP_STATEMENTS)
    .map((s) => ({ ...s, share: sum > 0 ? s.totalMs / sum : 0 }));
}

/** Uma linha por tabela, juntando as métricas; as mais lidas por inteiro primeiro. */
export function tableUsage(raw: readonly RawSeries[], b: Buckets): TableUsage[] {
  const rows = new Map<string, TableUsage>();
  const total = (s: RawSeries) => {
    const inc = counterIncreaseBuckets([s], b).filter((v) => v !== null);
    return inc.length ? inc.reduce((x, y) => x + y, 0) : null;
  };
  const last = (s: RawSeries) =>
    s.samples.length ? s.samples.reduce((x, y) => (y.t > x.t ? y : x)).v : null;
  const fields: Partial<
    Record<MetricName, [Exclude<keyof TableUsage, 'database' | 'table'>, typeof total]>
  > = {
    db_table_live_rows: ['liveRows', last],
    db_table_seq_scans_total: ['fullScans', total],
    db_table_seq_rows_read_total: ['fullScanRows', total],
    db_table_index_scans_total: ['indexScans', total],
    db_table_unused_indexes: ['unusedIndexes', last],
    db_table_missing_index_uses_total: ['missingIndexUses', total],
    db_table_missing_index_impact_ratio: ['missingIndexGain', last],
  };
  for (const s of raw) {
    const field = fields[s.metric];
    const table = s.labels.table;
    if (!field || !table) continue;
    const database = s.labels.database ?? '';
    const key = objectKey(database, table);
    const row = rows.get(key) ?? {
      database,
      table,
      liveRows: null,
      fullScans: null,
      fullScanRows: null,
      indexScans: null,
      unusedIndexes: null,
      missingIndexUses: null,
      missingIndexGain: null,
    };
    row[field[0]] = field[1](s);
    rows.set(key, row);
  }
  const weight = (r: TableUsage) =>
    r.fullScanRows ?? (r.missingIndexUses ?? 0) * (r.missingIndexGain ?? 0);
  const sorted = [...rows.values()].sort(
    (x, y) => weight(y) - weight(x) || x.table.localeCompare(y.table),
  );
  // Índice sem uso não pode sumir da lista só porque a tabela é pouco lida.
  return [
    ...sorted.slice(0, TOP_TABLES),
    ...sorted.slice(TOP_TABLES).filter((r) => (r.unusedIndexes ?? 0) > 0),
  ];
}

/** Bancos fora de ONLINE na última coleta e os que apareceram na janela mas não estão mais nela. */
export function databaseStates(series: readonly RawSeries[]): DatabaseState[] {
  const last = [...groupBy(series, 'database')].flatMap(([database, group]) => {
    const p = latestValue(group);
    return p ? [{ database, ...p }] : [];
  });
  const at = Math.max(...last.map((x) => x.t));
  return last
    .filter((x) => x.t < at || x.v !== 0)
    .map((x) => ({
      database: x.database,
      state: x.t < at ? null : x.v,
      lastSeenAt: new Date(x.t).toISOString(),
    }))
    .sort((x, y) => x.database.localeCompare(y.database));
}

export function deadlockSeries(series: readonly RawSeries[], b: Buckets): DashboardSeries[] {
  const values = counterIncreaseBuckets(series, b);
  if (values.every((v) => v === null)) return [];
  return [
    { key: 'deadlocks', label: 'Conflitos (deadlocks)', unit: 'count', points: points(b, values) },
  ];
}

const sizeAt = (group: readonly RawSeries[]) =>
  Math.max(0, ...group.flatMap((s) => s.samples.slice(-1).map((p) => p.v)));

/** Os maiores bancos e a soma dos demais: mais linhas que isso ninguém distingue. */
export function sizeSeries(series: readonly RawSeries[], b: Buckets): DashboardSeries[] {
  const sorted = [...groupBy(series, 'database')].sort(([, x], [, y]) => sizeAt(y) - sizeAt(x));
  const shown = sorted.length > TOP_SIZES + 1 ? sorted.slice(0, TOP_SIZES) : sorted;
  const rest = sorted.slice(shown.length).flatMap(([, g]) => g);
  const line = (key: string, label: string, g: readonly RawSeries[]): DashboardSeries => ({
    key,
    label,
    unit: 'bytes',
    points: points(b, heldBuckets(g, b)),
  });
  return [
    ...shown.map(([db, g]) => line(`db:${db}`, db || '(instância)', g)),
    ...(rest.length ? [line('rest', 'Demais bancos', rest)] : []),
  ].filter((s) => s.points.some(([, v]) => v !== null));
}

/** Soma do crescimento de cada banco: banco criado no meio do período não conta como crescimento. */
export function growthOf(series: readonly RawSeries[]): InstanceDashboard['growth'] {
  let changeBytes = 0;
  let spanMs = 0;
  for (const s of series) {
    if (s.samples.length < 2) continue;
    const sorted = [...s.samples].sort((x, y) => x.t - y.t);
    const [first, end] = [sorted[0]!, sorted[sorted.length - 1]!];
    changeBytes += end.v - first.v;
    spanMs = Math.max(spanMs, end.t - first.t);
  }
  return spanMs > 0 ? { changeBytes, spanMs } : null;
}

/** Coleta lenta roda a cada 5 min ou mais (até 1 h): mais velho que isto não diz como está agora. */
export const BACKUP_FRESH_MS = 2 * 60 * 60_000;

/** Última leitura de backup de cada banco, com a idade trazida para agora. */
export function backupStatus(raw: readonly RawSeries[], nowMs: number): BackupStatus[] {
  // SQL Server mede por banco; PostgreSQL e Oracle, por rotina de backup.
  const subject = (s: RawSeries) => s.labels.database ?? s.labels.routine ?? '';
  const last = (metric: MetricName, database: string) =>
    raw
      .filter((s) => s.metric === metric && subject(s) === database)
      .flatMap((s) => s.samples)
      .reduce<{ t: number; v: number } | null>((x, y) => (!x || y.t >= x.t ? y : x), null);
  const names = new Set(raw.filter((s) => s.metric === 'db_backup_age_ms').map(subject));
  const all = [...names].sort().flatMap((database) => {
    const age = last('db_backup_age_ms', database);
    if (!age || nowMs - age.t > BACKUP_FRESH_MS) return [];
    const log = last('db_backup_log_age_ms', database);
    const ok = last('db_backup_last_run_ok', database);
    const elapsed = Math.max(0, nowMs - age.t);
    return [
      {
        database,
        recorded: last('db_backup_recorded', database)?.v === 1,
        ageMs: age.v + elapsed,
        // Mudou para SIMPLE: a série do log parou e não vale mais.
        logAgeMs: log && log.t >= age.t ? log.v + elapsed : null,
        logIntervalMs:
          raw
            .filter(
              (s) =>
                s.metric === 'db_backup_kind_interval_ms' &&
                s.labels.kind === 'log' &&
                s.labels.database === database,
            )
            .flatMap((s) => s.samples)
            .find((p) => p.t === age.t)?.v ?? null,
        intervalMs: last('db_backup_interval_ms', database)?.v ?? null,
        lastRunOk: ok ? ok.v === 1 : null,
      },
    ];
  });
  // Como na DB-013: backup por script que já terminou bem explica o RMAN sem nenhum registro.
  const scripts = new Set(raw.flatMap((s) => (s.labels.database ? [] : (s.labels.routine ?? []))));
  const scriptWorks = all.some((b) => scripts.has(b.database) && b.recorded);
  return scriptWorks ? all.filter((b) => b.recorded || scripts.has(b.database)) : all;
}
