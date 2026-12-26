import type { DashboardSeries, FindingDetail } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  chartTooltip,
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
