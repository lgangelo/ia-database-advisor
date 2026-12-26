import type { DatabaseInstance, MetricName } from '@advisor/contracts';
import { FixedClock } from '@advisor/core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  heldBuckets,
  InstanceDashboardService,
  makeBuckets,
  MemoryMetricsReader,
  MetricsQueryService,
  type RawSeries,
} from './index';
import { backupStatus, growthOf, sizeSeries, statementUsage, tableUsage } from './usage';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-25T12:34:20Z');
const raw = (
  metric: MetricName,
  labels: Record<string, string>,
  samples: [number, number][],
): RawSeries => ({ metric, labels, samples: samples.map(([t, v]) => ({ t, v })) });

describe('uso por consulta e por tabela (T-129)', () => {
  it('consultas: soma execuções × média, casando pelo horário', () => {
    const q = (id: string) => ({ database: 'erp', query_id: id });
    const out = statementUsage(
      [
        raw('db_statement_executions', q('1'), [
          [1, 10],
          [2, 30],
        ]),
        raw('db_statement_duration_ms', q('1'), [
          [1, 100],
          [2, 200],
        ]),
        raw('db_statement_logical_reads', q('1'), [[2, 50]]),
        raw('db_statement_executions', q('2'), [
          [0, 1000],
          [1, 1000],
        ]),
        raw('db_statement_duration_ms', q('2'), [
          [0, 9],
          [1, 1],
        ]),
        // Sem a média não há como saber o tempo: fica de fora, não vira zero.
        raw('db_statement_executions', q('3'), [[1, 5]]),
      ],
      1,
    );
    expect(out).toEqual([
      {
        database: 'erp',
        queryId: '1',
        executions: 40,
        totalMs: 7000,
        avgMs: 175,
        share: 0.875,
        avgReads: 50,
      },
      expect.objectContaining({ queryId: '2', totalMs: 1000, share: 0.125, avgReads: null }),
    ]);
  });

  it('tabelas: aumento no período, último valor e nulo no que não chegou', () => {
    const b = makeBuckets(NOW, HOUR);
    const t = { database: 'erp', table: 'public.nota' };
    const at = [b.startMs - 1000, b.startMs + HOUR / 2] as const;
    const [row] = tableUsage(
      [
        raw('db_table_seq_scans_total', t, [
          [at[0], 100],
          [at[1], 104],
        ]),
        raw('db_table_seq_rows_read_total', t, [
          [at[0], 0],
          [at[1], 4_000_000],
        ]),
        raw('db_table_unused_indexes', t, [[at[1], 2]]),
      ],
      b,
    );
    expect(row).toMatchObject({
      table: 'public.nota',
      fullScans: 4,
      fullScanRows: 4_000_000,
      unusedIndexes: 2,
      indexScans: null,
      missingIndexUses: null,
    });
  });

  it('crescimento: banco novo no meio do período não conta como crescimento', () => {
    const size = (db: string, s: [number, number][]) =>
      raw('db_database_size_bytes', { database: db }, s);
    expect(
      growthOf([
        size('erp', [
          [0, 100],
          [DAY, 130],
        ]),
        size('novo', [[DAY, 5000]]),
      ]),
    ).toEqual({ changeBytes: 30, spanMs: DAY });
    expect(growthOf([size('novo', [[DAY, 5000]])])).toBeNull();
    const b = makeBuckets(NOW, HOUR);
    const many = ['a', 'b', 'c', 'd', 'e'].map((db, i) => size(db, [[b.startMs, 100 - i]]));
    expect(sizeSeries(many, b).map((s) => s.label)).toEqual(['a', 'b', 'c', 'Demais bancos']);
    expect(sizeSeries(many, b).at(-1)!.points[0]![1]).toBe(97 + 96);
  });

  it('valor de coleta lenta vale até a próxima; buraco maior continua buraco; pico não some', () => {
    const b = makeBuckets(NOW, 60 * MIN);
    const s = raw('db_database_size_bytes', {}, [
      [b.startMs, 1],
      [b.startMs + 5 * MIN, 2],
      [b.startMs + 10 * MIN, 3],
      [b.startMs + 40 * MIN, 4],
    ]);
    const v = heldBuckets([s], b);
    expect(v.slice(0, 11)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3]);
    expect(v[30]).toBeNull();
    expect(v.slice(40, 42)).toEqual([4, null]);
    const wide = { startMs: 0, endMs: 4000, stepMs: 4000, count: 1 };
    const db = (n: string, x: number[]) =>
      raw(
        'db_blocked_sessions',
        { database: n },
        x.map((y, i) => [i * 1000, y]),
      );
    expect(heldBuckets([db('a', [0, 3, 0]), db('b', [0, 0, 2])], wide, 'peak')).toEqual([3]);
    expect(heldBuckets([db('a', [1, 2, 3])], wide, 'mean')).toEqual([2]);
  });
});

describe('backup por banco (DB-013)', () => {
  const raw = (metric: MetricName, database: string, agoMs: number, v: number) => ({
    metric,
    labels: { database },
    samples: [
      { t: NOW - agoMs - 5 * MIN, v: v - 5 * MIN },
      { t: NOW - agoMs, v },
    ],
  });

  it('rotina por script: prazo próprio e resultado da última execução', () => {
    const one = (metric: MetricName, v: number) => ({
      metric,
      labels: { routine: 'noturno' },
      samples: [{ t: NOW - MIN, v }],
    });
    expect(
      backupStatus(
        [
          one('db_backup_age_ms', HOUR),
          one('db_backup_recorded', 1),
          one('db_backup_interval_ms', DAY),
          one('db_backup_last_run_ok', 0),
        ],
        NOW,
      ),
    ).toEqual([
      {
        database: 'noturno',
        recorded: true,
        ageMs: HOUR + MIN,
        logAgeMs: null,
        logIntervalMs: null,
        intervalMs: DAY,
        lastRunOk: false,
      },
    ]);
  });

  it('RMAN sem registro: some só quando um backup por script já terminou bem', () => {
    const script = (recorded: number) =>
      (['db_backup_age_ms', 'db_backup_recorded'] as const).map((metric) => ({
        metric,
        labels: { routine: 'noturno' },
        samples: [{ t: NOW - MIN, v: metric === 'db_backup_recorded' ? recorded : HOUR }],
      }));
    const rman = [
      raw('db_backup_age_ms', 'PRD', MIN, 7 * DAY),
      raw('db_backup_recorded', 'PRD', MIN, 0),
    ];
    const names = (list: RawSeries[]) => backupStatus(list, NOW).map((b) => b.database);
    expect(names([...rman, ...script(1)])).toEqual(['noturno']);
    expect(names([...rman, ...script(0)])).toEqual(['PRD', 'noturno']);
    expect(names(rman)).toEqual(['PRD']);
  });

  it('última leitura, com a idade trazida para agora; leitura velha não conta', () => {
    const r = backupStatus(
      [
        raw('db_backup_age_ms', 'erp', 4 * MIN, 2 * HOUR),
        raw('db_backup_recorded', 'erp', 4 * MIN, 1),
        raw('db_backup_log_age_ms', 'erp', 4 * MIN, 10 * MIN),
        // Virou SIMPLE: a série do log parou antes.
        raw('db_backup_age_ms', 'site', 0, 35 * DAY),
        raw('db_backup_recorded', 'site', 0, 0),
        raw('db_backup_log_age_ms', 'site', 30 * MIN, HOUR),
        raw('db_backup_age_ms', 'removido', 3 * HOUR, HOUR),
      ],
      NOW,
    );
    const sql = { logIntervalMs: null, intervalMs: null, lastRunOk: null };
    expect(r).toEqual([
      { database: 'erp', recorded: true, ageMs: 2 * HOUR + 4 * MIN, logAgeMs: 14 * MIN, ...sql },
      { database: 'site', recorded: false, ageMs: 35 * DAY, logAgeMs: null, ...sql },
    ]);
  });
});

describe('janelas de 7 e 30 dias', () => {
  const ORG = '0193f6c2-0000-7000-8000-00000000000a';
  const INST = '0193f6a0-1111-7222-8333-00000000000a';
  const pool = {
    connect: async () => ({
      query: async (sql: string) => ({
        rows: /FROM database_instances/.test(sql) ? [{ id: INST }] : [],
      }),
      release: () => undefined,
    }),
  } as unknown as pg.Pool;
  const line = (name: string, everyMs: number, days: number, f: (t: number) => number) => {
    const timestamps: number[] = [];
    for (let t = NOW - days * DAY; t <= NOW - 20_000; t += everyMs) timestamps.push(t);
    return {
      metric: { __name__: name, organization_id: ORG, instance_id: INST },
      timestamps,
      values: timestamps.map(f),
    };
  };

  it.each(['7d', '30d'] as const)('%s: taxa certa, fim no presente e comparação', async (range) => {
    const days = range === '7d' ? 7 : 30;
    const start = NOW - days * DAY;
    const reader = new MemoryMetricsReader([
      line('db_up', 5 * MIN, days, () => 1),
      line('db_connections_total', 5 * MIN, days, () => 40),
      // 2 por segundo no período; metade disso no anterior.
      line('db_transactions_total', 5 * MIN, days * 2, (t) =>
        t < start ? (t - start) / 1000 + 1e9 : (2 * (t - start)) / 1000 + 1e9,
      ),
      line('db_collector_up', 5 * MIN, days, () => 1),
    ]);
    const service = new InstanceDashboardService({
      instances: { get: async () => ({ id: INST, engine: 'postgresql' }) as DatabaseInstance },
      metrics: new MetricsQueryService({ pool, reader, maxRangeMs: 27 * HOUR }),
      clock: new FixedClock(new Date(NOW)),
    });
    const d = await service.get(ORG, INST, range);
    const values = d.series.transactions[0]!.points.map(([, v]) => v);
    expect(values).toHaveLength(range === '7d' ? 60 : 30);
    // O horário da amostra dentro do passo não chega: a taxa pode variar uma coleta por ponto.
    for (const v of values.slice(1)) expect(Math.abs(v! - 2)).toBeLessThan(0.08);
    for (const [, v] of d.previous.transactions[0]!.points.slice(2, -1)) {
      expect(v).toBeCloseTo(1, 1);
    }
    expect(d.range.endMs - NOW).toBeLessThanOrEqual(d.range.stepMs / 12);
    // O valor atual tem o horário real da coleta, não o do passo.
    expect(NOW - Date.parse(d.availability.lastSampleAt!)).toBeLessThan(6 * MIN);
    // Falhas de coleta contam toda coleta das últimas 24 h.
    expect(d.collectors[0]!.samples).toBeGreaterThanOrEqual(288);
  });

  it.each(['15m', '24h', '30d'] as const)('backup por banco em %s', async (range) => {
    const backup = (name: string, f: (t: number) => number) => {
      const l = line(name, 5 * MIN, 31, f);
      return { ...l, metric: { ...l.metric, database: 'erp' } };
    };
    const service = new InstanceDashboardService({
      instances: { get: async () => ({ id: INST, engine: 'sqlserver' }) as DatabaseInstance },
      metrics: new MetricsQueryService({
        pool,
        reader: new MemoryMetricsReader([
          backup('db_backup_age_ms', (t) => t - (NOW - 40 * DAY)),
          backup('db_backup_recorded', () => 1),
        ]),
        maxRangeMs: 27 * HOUR,
      }),
      clock: new FixedClock(new Date(NOW)),
    });
    const [b] = (await service.get(ORG, INST, range)).backups;
    expect(b).toMatchObject({ database: 'erp', recorded: true, logAgeMs: null });
    expect(Math.abs(b!.ageMs - 40 * DAY)).toBeLessThanOrEqual(5 * MIN);
  });
});
