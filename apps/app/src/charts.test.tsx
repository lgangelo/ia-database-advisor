import type { DashboardSeries, FindingDetail } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  axisDigits,
  chartTooltip,
  dataStart,
  DEFAULT_THEME,
  formatValue,
  sparklinePaths,
  timeSeriesOption,
} from './lib/dashboard';
import { evidenceChart } from './lib/evidence-chart';

const serie = (unit: DashboardSeries['unit'], values: (number | null)[]): DashboardSeries => ({
  key: 'k',
  label: 'Uso',
  unit,
  points: values.map((v, i) => [i * 60_000, v]),
});

describe('dica do gráfico', () => {
  const show = (v: number | null) => formatValue(v, 'count');
  const marks = [{ startMs: 60_000, endMs: 120_000, serious: true, title: 'Consultas <travadas>' }];

  it('diz o problema que estava aberto naquele instante, sem aceitar HTML do agente', () => {
    const rows = [{ seriesName: '<b>erp</b>', value: [60_000, 3], marker: '<i></i>' }];
    const html = chartTooltip(rows, show, marks, 60_000);
    expect(html).toContain('&lt;b&gt;erp&lt;/b&gt;: <strong>3</strong>');
    expect(html).toContain('Problema: Consultas &lt;travadas&gt;');
  });

  it('fora do problema não cita nenhum; sem medida, diz "sem dado"', () => {
    const html = chartTooltip([{ seriesName: 'A', value: [300_000, null] }], show, marks, 60_000);
    expect(html).not.toContain('Problema');
    expect(html).toContain('sem dado');
  });
});

describe('linha de limite', () => {
  it('tem nome e valor, e cabe no eixo mesmo acima das medidas', () => {
    const o = timeSeriesOption([serie('ratio', [0.2, 0.3])], DEFAULT_THEME, {
      limits: [{ value: 0.85, label: 'Limite' }],
    });
    expect(o.series[0]).toMatchObject({
      markLine: { data: [{ yAxis: 0.85, name: 'Limite: 85%' }] },
    });
    expect((o.yAxis as { max?: number }).max).toBe(1);
  });

  it('o limite seguinte só aparece quando as medidas chegam perto dele', () => {
    const limits = [
      { value: 1, label: 'Limite' },
      { value: 10, label: 'Alto' },
    ];
    const lines = (v: number) =>
      (
        timeSeriesOption([serie('sessions', [v, v])], DEFAULT_THEME, { limits })
          .series[0] as unknown as { markLine: { data: unknown[] } }
      ).markLine.data.length;
    expect(lines(2)).toBe(1);
    expect(lines(8)).toBe(2);
  });
});

describe('minigráfico', () => {
  it('parte do zero e interrompe o traço no buraco de coleta', () => {
    expect(sparklinePaths(serie('count', [0, 10, null, 5, 5]))).toEqual([
      'M0.0 22.0L25.0 2.0',
      'M75.0 12.0L100.0 12.0',
    ]);
  });

  it('banco recém-conectado: o traço não fica espremido no canto', () => {
    const vazios = Array<null>(58).fill(null);
    expect(sparklinePaths(serie('count', [...vazios, 5, 5]))).toEqual(['M88.9 2.0L100.0 2.0']);
  });

  it('razão usa a escala de 0 a 100%; sem medidas, não desenha', () => {
    expect(sparklinePaths(serie('ratio', [0.5, 0.5]))).toEqual(['M0.0 12.0L100.0 12.0']);
    expect(sparklinePaths(serie('count', [null, 3, null]))).toEqual([]);
  });
});

describe('gráfico da evidência', () => {
  const evidence = {
    ref: 'E1',
    role: 'detected',
    kind: 'series',
    description: '',
    metric: 'db_wait_duration_ms',
    labels: null,
    points: [
      { t: 2, v: 4.25 },
      { t: 1, v: 3 },
    ],
    values: {},
    truncated: false,
    windowStart: '2026-12-26T10:00:00Z',
    windowEnd: '2026-12-26T10:15:00Z',
  } as const;
  const finding = (over: object) =>
    ({ ruleId: 'DB-006', params: {}, evidence: [evidence], ...over }) as unknown as FindingDetail;

  it('usa o limite aplicado naquela avaliação, não o padrão da regra', () => {
    const chart = evidenceChart(
      finding({
        params: { effectiveMinWaitingTasks: { value: 2, provisional: true } },
        evidence: [
          evidence,
          {
            ...evidence,
            ref: 'E2',
            kind: 'threshold',
            metric: null,
            points: null,
            values: { effectiveMinWaitingTasks: 3.5 },
          },
        ],
      }),
    );
    expect(chart?.options.limits).toEqual([{ value: 3.5, label: 'Limite' }]);
    expect(chart?.series[0]?.points.map(([t]) => t)).toEqual([1, 2]);
    expect(chart?.options.format?.(4.25)).toBe('4,3');
  });

  it('com agravamento, mostra a evidência mais nova; resolvida não conta', () => {
    const later = { ...evidence, role: 'escalated', windowEnd: '2026-12-26T11:00:00Z' };
    const done = { ...evidence, role: 'resolved', windowEnd: '2026-12-26T12:00:00Z' };
    expect(evidenceChart(finding({ evidence: [evidence, later, done] }))?.windowEnd).toBe(
      later.windowEnd,
    );
  });

  it('sem pontos, ou com medida de 0 ou 1, não há gráfico', () => {
    expect(evidenceChart(finding({ evidence: [{ ...evidence, points: null }] }))).toBeNull();
    expect(
      evidenceChart(finding({ ruleId: 'DB-001', evidence: [{ ...evidence, metric: 'db_up' }] })),
    ).toBeNull();
  });
});

describe('banco recém-conectado', () => {
  const range = { startMs: 0, endMs: 60 * 60_000, stepMs: 60_000 };
  const vazio = (n: number) => Array<null>(n).fill(null);

  it('o gráfico começa na primeira medida, com pelo menos dez pontos de largura', () => {
    const poucos = serie('count', [...vazio(57), 1, 2, 3]);
    expect(dataStart(range, [[poucos]])).toEqual({ firstMs: 57 * 60_000, from: 50 * 60_000 });
    const meia = serie('count', [...vazio(30), ...Array<number>(30).fill(1)]);
    expect(dataStart(range, [[poucos], [meia]])).toEqual({
      firstMs: 30 * 60_000,
      from: 30 * 60_000,
    });
    expect(timeSeriesOption([poucos], DEFAULT_THEME, { from: 5 }).xAxis.min).toBe(5);
  });

  it('com o período quase todo medido, ou sem medida nenhuma, mostra tudo', () => {
    expect(dataStart(range, [[serie('count', [...vazio(5), 1])]])).toBeNull();
    expect(dataStart(range, [[serie('count', vazio(60))], []])).toBeNull();
  });
});

describe('rótulos do eixo', () => {
  it('têm as casas que a escala pede, sem repetir', () => {
    const rotulos = (unit: DashboardSeries['unit'], v: number, opts = {}) => {
      const axis = timeSeriesOption([serie(unit, [0, v])], DEFAULT_THEME, opts).yAxis.axisLabel;
      return [0, v / 2, v].map((x) => axis.formatter(x));
    };
    expect(rotulos('ratio', 0.0012)).toEqual(['0%', '0,06%', '0,12%']);
    expect(rotulos('count', 0.3, { perSecond: true })).toEqual(['0/s', '0,15/s', '0,3/s']);
    expect(rotulos('ratio', 0.8)).toEqual(['0%', '40%', '80%']);
    expect(axisDigits(0)).toBe(0);
  });
});
