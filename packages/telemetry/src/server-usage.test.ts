import type { MetricName } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { makeBuckets, type RawSeries } from './index';
import { ioLatency, logUsage, volumeUsage } from './server-usage';

const MIN = 60_000;
const b = makeBuckets(60 * MIN, 60 * MIN, 12); // 12 pontos de 5 min
const raw = (
  metric: MetricName,
  labels: Record<string, string>,
  ...samples: [min: number, v: number][]
): RawSeries => ({ metric, labels, samples: samples.map(([m, v]) => ({ t: m * MIN, v })) });
const values = (s: { points: [number, number | null][] } | undefined) =>
  s?.points.map(([, v]) => v);

describe('latência de disco', () => {
  const app = { database: 'app' };

  it('espera ÷ operações entre coletas; sem operação é buraco, não zero', () => {
    const { series, databases } = ioLatency(
      [
        raw('db_io_reads_total', app, [1, 100], [6, 200], [11, 200]),
        raw('db_io_read_stall_ms_total', app, [1, 1000], [6, 1500], [11, 1500]),
      ],
      b,
    );
    expect(series.map((s) => s.key)).toEqual(['read']);
    expect(values(series[0])!.slice(0, 3)).toEqual([null, 5, null]);
    expect(databases).toEqual([{ database: 'app', readMs: 5, writeMs: null, waitMs: 500 }]);
  });

  it('reinício: o par com contador menor é descartado, sem latência negativa nem inventada', () => {
    const { series } = ioLatency(
      [
        raw('db_io_writes_total', app, [1, 1000], [6, 50], [11, 150]),
        raw('db_io_write_stall_ms_total', app, [1, 9000], [6, 100], [11, 400]),
      ],
      b,
    );
    expect(values(series[0])!.slice(0, 3)).toEqual([null, null, 3]);
  });

  it('a média pesa pelas operações de cada banco; a lista vem de quem mais esperou', () => {
    const { series, databases } = ioLatency(
      [
        raw('db_io_reads_total', app, [1, 0], [6, 900]),
        raw('db_io_read_stall_ms_total', app, [1, 0], [6, 900]),
        raw('db_io_reads_total', { database: 'raro' }, [1, 0], [6, 100]),
        raw('db_io_read_stall_ms_total', { database: 'raro' }, [1, 0], [6, 4100]),
      ],
      b,
    );
    expect(values(series[0])![1]).toBe(5);
    expect(databases.map((d) => [d.database, d.readMs])).toEqual([
      ['raro', 41],
      ['app', 1],
    ]);
  });
});

it('log: os mais cheios, com o motivo; sem o motivo, null', () => {
  const { series, databases } = logUsage(
    [
      raw('db_log_used_ratio', { database: 'a' }, [1, 0.2]),
      raw('db_log_used_ratio', { database: 'b' }, [1, 0.9]),
      raw('db_log_reuse_wait', { database: 'b' }, [1, 2]),
    ],
    b,
    'last',
  );
  expect(series.map((s) => s.label)).toEqual(['b', 'a']);
  expect(databases).toEqual([
    { database: 'b', usedRatio: 0.9, reuseWait: 2 },
    { database: 'a', usedRatio: 0.2, reuseWait: null },
  ]);
});

it('volumes: só os da última coleta, o mais cheio primeiro', () => {
  const vol = (mount: string, size: number, free: number, at: number) => [
    raw('db_volume_size_bytes', { mount }, [at, size]),
    raw('db_volume_available_bytes', { mount }, [at, free]),
  ];
  expect(
    volumeUsage([...vol('C:\\', 100, 50, 9), ...vol('D:\\', 100, 5, 9), ...vol('X:\\', 9, 1, 4)]),
  ).toEqual([
    { mount: 'D:\\', sizeBytes: 100, availableBytes: 5 },
    { mount: 'C:\\', sizeBytes: 100, availableBytes: 50 },
  ]);
  expect(volumeUsage([])).toEqual([]);
});
