import type { DashboardSeries, FindingSummary, TableUsage } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  bytesAxis,
  DEFAULT_THEME,
  formatPerSecond,
  formatUptime,
  timeSeriesOption,
  waitHeatmapOption,
} from '@/lib/dashboard';
import { loadNote } from '@/lib/host';
import {
  comparisonText,
  databaseStateRows,
  growthText,
  markText,
  problemMarks,
  scanAdvice,
} from '@/lib/usage';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const series = (values: (number | null)[], stepMs = 60_000): DashboardSeries[] => [
  { key: 's', label: 'S', unit: 'count', points: values.map((v, i) => [i * stepMs, v]) },
];

describe('textos dos gráficos (T-129)', () => {
  it('compara a média com o período anterior e se cala sem base', () => {
    expect(comparisonText(series([3, 3]), series([2, 2]))).toBe(
      'Na média, 50% acima do período anterior.',
    );
    expect(comparisonText(series([1, 1]), series([2, 2]))).toContain('50% abaixo');
    expect(comparisonText(series([1, 1]), [])).toBeNull();
    expect(comparisonText(series([1, 1, 1]), series([5, null, null]))).toBeNull();
  });

  it('crescimento só projeta com pelo menos 3 dias de medida', () => {
    expect(growthText({ changeBytes: 1024 ** 3, spanMs: 10 * DAY })).toBe(
      'Cresceu 1 GB em 10 d. Nesse ritmo, mais 3 GB em 30 dias.',
    );
    expect(growthText({ changeBytes: 1024, spanMs: HOUR })).not.toContain('Nesse ritmo');
    expect(growthText({ changeBytes: 0, spanMs: DAY })).toBe('Sem mudança de tamanho em 1 d.');
    expect(growthText(null)).toContain('duas medidas');
  });

  it('marca só problemas que tocam o período, sem os leves', () => {
    const f = (id: string, severity: string, first: number, end: number | null) =>
      ({
        id,
        severity,
        ruleId: 'DB-002',
        subject: 'instance',
        title: 't',
        summary: 's',
        firstSeenAt: new Date(first).toISOString(),
        resolvedAt: end === null ? null : new Date(end).toISOString(),
      }) as FindingSummary;
    const marks = problemMarks(
      [
        f('antes', 'HIGH', 0, HOUR),
        f('leve', 'LOW', 11 * HOUR, null),
        f('aberto', 'HIGH', 5 * HOUR, null),
        f('fechado', 'MEDIUM', 11 * HOUR, 11.5 * HOUR),
        // Descoberto agora, mas não aconteceu agora: não pinta o gráfico.
        { ...f('backup', 'HIGH', 11 * HOUR, null), ruleId: 'DB-013', subject: 'vendas' },
      ],
      { startMs: 10 * HOUR, endMs: 13 * HOUR },
      12 * HOUR,
    );
    expect(marks.map((m) => [m.id, m.startMs / HOUR, m.endMs / HOUR, m.serious])).toEqual([
      ['aberto', 5, 12, true],
      ['fechado', 11, 11.5, false],
    ]);
    expect(marks.map((m) => m.whole)).toEqual([true, false]);
    expect(markText(marks[0]!)).toContain('ainda aberto');
    expect(markText(marks[1]!)).toContain('durante 30 min');
  });

  it('leitura de tabela pequena por inteiro não vira recomendação', () => {
    const t = { fullScans: 100, fullScanRows: 5000, indexScans: 0 } as TableUsage;
    expect(scanAdvice(t)).toContain('normal');
    expect(scanAdvice({ ...t, fullScanRows: 5e8 })).toBe('Vale avaliar um índice');
  });
});

describe('bancos fora do ar (DB-016)', () => {
  it('graves primeiro; OFFLINE só aparece; banco sumido e código novo são ditos como são', () => {
    const lastSeenAt = new Date(0).toISOString();
    const rows = databaseStateRows([
      { database: 'antigo', state: 6, lastSeenAt },
      { database: 'novo', state: 42, lastSeenAt },
      { database: 'sumiu', state: null, lastSeenAt },
      { database: 'vendas', state: 4, lastSeenAt },
    ]);
    expect(rows.map((r) => [r.database, r.state, r.serious])).toEqual([
      ['vendas', 'SUSPECT', true],
      ['antigo', 'OFFLINE', false],
      ['novo', 'Código 42', false],
      ['sumiu', 'Saiu da lista', false],
    ]);
  });
});

describe('eixos e dicas', () => {
  it('bytes com divisões redondas em base 1024', () => {
    expect(bytesAxis(2.5 * 1024 ** 3)).toEqual({ interval: 512 * 1024 ** 2, max: 2.5 * 1024 ** 3 });
    expect(bytesAxis(0)).toBeNull();
  });

  it('tempo ligado em dias, taxa pequena não vira zero, carga explicada', () => {
    expect(formatUptime(169.2 * HOUR)).toBe('7 d 1 h');
    expect(formatPerSecond(0.004)).toBe('< 0,1/s');
    expect(formatPerSecond(0)).toBe('0/s');
    expect(loadNote(1.17, 1)).toBe('Acima do que 1 CPU atende: há tarefas na fila.');
  });

  it('eixo mostra o dia em 7 dias e a hora em 1 hora', () => {
    const label = (stepMs: number) =>
      timeSeriesOption(series(Array(60).fill(1), stepMs), DEFAULT_THEME).xAxis.axisLabel.formatter(
        Date.parse('2026-12-25T15:00:00Z'),
      );
    expect(label(60_000)).toMatch(/^\d{2}:\d{2}$/);
    expect(label((7 * DAY) / 60)).toMatch(/^\d{2}\/\d{2}$/);
  });

  it('nome de espera vindo do agente não vira HTML na dica', () => {
    const option = waitHeatmapOption(
      { classes: ['<img src=x onerror=alert(1)>'], buckets: [0], cells: [[0, 0, 1]], top: [] },
      DEFAULT_THEME,
    );
    expect(option.tooltip.formatter({ value: [0, 0, 1] })).not.toContain('<img');
  });
});
