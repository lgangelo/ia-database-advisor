import type {
  DashboardSeries,
  DatabaseLogStatus,
  DatabaseLatency,
  VolumeUsage,
} from '@advisor/contracts';
import {
  type Buckets,
  groupBy,
  heldBuckets,
  latestValue,
  points,
  type PointValue,
} from './dashboard';
import type { RawSeries } from './query.service';

/** Contas dos gráficos de disco, log e volumes (T-150). Hoje só o SQL Server manda estas métricas. */

const TOP = 3;

type Op = 'read' | 'write';
const LATENCY = {
  read: ['db_io_reads_total', 'db_io_read_stall_ms_total'],
  write: ['db_io_writes_total', 'db_io_write_stall_ms_total'],
} as const;

/**
 * Operações e espera entre duas coletas seguidas de um banco. Se algum contador caiu (instância
 * reiniciada, banco reaberto ou arquivo removido), o par não diz nada e é descartado.
 */
function latencyPairs(raw: readonly RawSeries[], database: string, op: Op) {
  const [opsMetric, stallMetric] = LATENCY[op];
  const samples = (metric: string) =>
    raw
      .filter((s) => s.metric === metric && (s.labels.database ?? '') === database)
      .flatMap((s) => s.samples);
  const stalls = new Map(samples(stallMetric).map((p) => [p.t, p.v]));
  const both = samples(opsMetric)
    .flatMap((p) => {
      const stall = stalls.get(p.t);
      return stall === undefined ? [] : [{ t: p.t, ops: p.v, stall }];
    })
    .sort((a, b) => a.t - b.t);
  return both.slice(1).flatMap((cur, i) => {
    const prev = both[i]!;
    const [ops, stall] = [cur.ops - prev.ops, cur.stall - prev.stall];
    return ops < 0 || stall < 0 ? [] : [{ from: prev.t, to: cur.t, ops, stall }];
  });
}

/** Acima de tantas vezes o espaço normal entre coletas, o trecho é falta de dado. */
const MAX_GAP = 3;

/** Latência média (espera ÷ operações) em todos os bancos, e os bancos que mais esperaram. */
export function ioLatency(
  raw: readonly RawSeries[],
  b: Buckets,
): { series: DashboardSeries[]; databases: DatabaseLatency[] } {
  const names = [
    ...groupBy(
      raw.filter((s) => s.metric === 'db_io_reads_total' || s.metric === 'db_io_writes_total'),
      'database',
    ).keys(),
  ];
  const at = (t: number) => Math.floor((t - b.startMs) / b.stepMs);
  const totals = new Map<string, Record<Op, { ops: number; stall: number }>>();
  const line = (op: Op, label: string): DashboardSeries[] => {
    const sum = Array.from({ length: b.count }, () => ({ ops: 0, stall: 0 }));
    for (const database of names) {
      const pairs = latencyPairs(raw, database, op);
      const gaps = pairs.map((p) => p.to - p.from).sort((x, y) => x - y);
      const typical = gaps[Math.floor((gaps.length - 1) / 2)] ?? 0;
      const total = totals.get(database) ?? {
        read: { ops: 0, stall: 0 },
        write: { ops: 0, stall: 0 },
      };
      for (const p of pairs) {
        const last = at(p.to);
        if (last < 0 || last >= b.count) continue;
        total[op].ops += p.ops;
        total[op].stall += p.stall;
        const first =
          p.to - p.from > MAX_GAP * typical ? last : Math.min(last, Math.max(0, at(p.from) + 1));
        for (let i = first; i <= last; i++) {
          sum[i]!.ops += p.ops;
          sum[i]!.stall += p.stall;
        }
      }
      totals.set(database, total);
    }
    // Sem operação no ponto não há latência: buraco, não zero.
    const values = sum.map((s) => (s.ops > 0 ? s.stall / s.ops : null));
    return values.some((v) => v !== null)
      ? [{ key: op, label, unit: 'ms', points: points(b, values) }]
      : [];
  };
  const series = [...line('read', 'Leitura'), ...line('write', 'Escrita')];
  const mean = (s: { ops: number; stall: number }) => (s.ops > 0 ? s.stall / s.ops : null);
  const databases = [...totals]
    .map(([database, { read, write }]) => ({
      database,
      readMs: mean(read),
      writeMs: mean(write),
      waitMs: read.stall + write.stall,
    }))
    .filter((d) => d.waitMs > 0)
    .sort((x, y) => y.waitMs - x.waitMs || x.database.localeCompare(y.database))
    .slice(0, TOP);
  return { series, databases };
}

/** Uso do log dos bancos mais cheios, com o motivo de o espaço não ser reaproveitado. */
export function logUsage(
  raw: readonly RawSeries[],
  b: Buckets,
  level: PointValue,
): { series: DashboardSeries[]; databases: DatabaseLogStatus[] } {
  const waits = groupBy(
    raw.filter((s) => s.metric === 'db_log_reuse_wait'),
    'database',
  );
  const top = [
    ...groupBy(
      raw.filter((s) => s.metric === 'db_log_used_ratio'),
      'database',
    ),
  ]
    .flatMap(([database, group]) => {
      const last = latestValue(group);
      return last ? [{ database, group, last }] : [];
    })
    .sort((x, y) => y.last.v - x.last.v || x.database.localeCompare(y.database))
    .slice(0, TOP);
  return {
    series: top
      .map(({ database, group }) => ({
        key: `db:${database}`,
        label: database || '(instância)',
        unit: 'ratio' as const,
        points: points(b, heldBuckets(group, b, level)),
      }))
      .filter((s) => s.points.some(([, v]) => v !== null)),
    databases: top.map(({ database, last }) => ({
      database,
      usedRatio: last.v,
      reuseWait: latestValue(waits.get(database) ?? [])?.v ?? null,
    })),
  };
}

/** Volumes da última coleta, o de menor parte livre primeiro. */
export function volumeUsage(raw: readonly RawSeries[]): VolumeUsage[] {
  const latest = (metric: string) =>
    new Map(
      [
        ...groupBy(
          raw.filter((s) => s.metric === metric),
          'mount',
        ),
      ].flatMap(([mount, group]) => {
        const p = latestValue(group);
        return p ? [[mount, p] as const] : [];
      }),
    );
  const sizes = latest('db_volume_size_bytes');
  const free = latest('db_volume_available_bytes');
  const at = Math.max(...[...sizes.values()].map((p) => p.t));
  return [...sizes]
    .flatMap(([mount, size]) => {
      const available = free.get(mount);
      // Volume que saiu da última coleta (disco trocado) não aparece como se ainda existisse.
      return size.t === at && size.v > 0 && available?.t === at
        ? [{ mount, sizeBytes: size.v, availableBytes: available.v }]
        : [];
    })
    .sort(
      (x, y) =>
        x.availableBytes / x.sizeBytes - y.availableBytes / y.sizeBytes ||
        x.mount.localeCompare(y.mount),
    );
}
