import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DashboardSeries } from '@advisor/contracts';
import { ChartStats } from '@/components/widgets/ChartStats';
import { DEFAULT_THEME, mergeMarks, seriesStats, timeSeriesOption } from '@/lib/dashboard';
import { formatWaiting, waitSeries } from '@/lib/waits';

const serie = (key: string, values: (number | null)[], stepMs = 60_000): DashboardSeries => ({
  key,
  label: key,
  unit: 'sessions',
  points: values.map((v, i) => [i * stepMs, v]),
});

describe('esperas por motivo', () => {
  const waits = {
    classes: ['LOCK', 'io', 'latch', 'novidade'],
    buckets: [0, 60_000, 120_000],
    cells: [
      [0, 0, 1500],
      [0, 2, 500],
      [0, 1, 1000],
      [2, 3, 250],
    ] as [number, number, number][],
    top: [],
  };

  it('soma as classes de cada grupo e deixa buraco onde nada foi medido', () => {
    const by = Object.fromEntries(waitSeries(waits).map((s) => [s.key, s.points.map((p) => p[1])]));
    expect(by).toEqual({
      disk: [1, null, 0],
      cpu: [0, null, 0],
      client: [0, null, 0],
      lock: [2, null, 0],
      other: [0, null, 0.25],
    });
    expect(formatWaiting(0.01)).toBe('< 0,1');
    expect(formatWaiting(0)).toBe('0');
  });

  it('a cor é do motivo, mesmo com outro sem espera', () => {
    const series = waitSeries(waits);
    const option = timeSeriesOption(series, DEFAULT_THEME, { stack: true });
    expect(option.series.map((s) => s.color)).toEqual([
      ...DEFAULT_THEME.series,
      DEFAULT_THEME.muted,
    ]);
    const html = renderToStaticMarkup(<ChartStats series={series} options={{ stack: true }} />);
    expect(html).toMatch(/line-key-4"[^>]*><\/span>Bloqueios/);
    expect(html).toContain('line-key-rest');
    expect(html).not.toContain('Processador');
  });
});

describe('números e faixas dos gráficos', () => {
  it('agora, mínimo e máximo; em 7 e 30 dias não há "agora"', () => {
    expect(seriesStats(serie('a', [3, null, 1]))).toEqual({ now: 1, min: 1, max: 3 });
    expect(seriesStats(serie('a', [3, 1], 86_400_000))).toEqual({ min: 1, max: 3 });
    expect(seriesStats(serie('a', [null]))).toBeNull();
  });

  it('o limite é tracejado, sem área, e não gasta cor', () => {
    const [limit, open] = timeSeriesOption(
      [serie('usable_max', [9, 9]), serie('open', [1, 2])],
      DEFAULT_THEME,
    ).series as { color?: string; areaStyle?: object; lineStyle: object }[];
    expect(limit).toMatchObject({ color: DEFAULT_THEME.muted, lineStyle: { type: 'dashed' } });
    expect(limit!.areaStyle).toBeUndefined();
    expect(open!.color).toBe(DEFAULT_THEME.series[0]);
    expect(open!.areaStyle).toBeDefined();
  });

  it('problemas sobrepostos viram trechos sem sobreposição, com a cor do mais grave', () => {
    expect(
      mergeMarks([
        { startMs: 0, endMs: 10, serious: false },
        { startMs: 5, endMs: 20, serious: true },
        { startMs: 15, endMs: 20, serious: false },
        { startMs: 30, endMs: 30, serious: true },
      ]),
    ).toEqual([
      { startMs: 0, endMs: 5, serious: false },
      { startMs: 5, endMs: 20, serious: true },
      { startMs: 30, endMs: 30, serious: true },
    ]);
  });
});
