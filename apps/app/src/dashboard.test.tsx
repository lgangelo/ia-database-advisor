import type { DashboardStat, FindingSummary, InstanceDashboard } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FindingsListWidget, StatWidget, TopNWidget } from '@/components/widgets/Widgets';
import {
  collectorLabel,
  connectionCapacityText,
  coverageText,
  DEFAULT_THEME,
  formatBytes,
  formatDurationMs,
  formatValue,
  NO_DATA,
  seriesSummary,
  timeSeriesOption,
  topNRows,
  trendOf,
  waitHeatmapOption,
} from '@/lib/dashboard';

const stat = (over: Partial<DashboardStat> = {}): DashboardStat => ({
  current: null,
  first: null,
  unit: 'count',
  lastSampleAt: null,
  ...over,
});

function dashboard(stats: Partial<InstanceDashboard['stats']> = {}): InstanceDashboard {
  return {
    instance: {
      id: '00000000-0000-4000-8000-000000000001',
      agentId: '00000000-0000-4000-8000-000000000002',
      name: 'ERP',
      engine: 'sqlserver',
      environment: 'production',
      collectionIntervalSeconds: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    range: { key: '1h', startMs: 0, endMs: 3_600_000, stepMs: 60_000 },
    generatedAt: '2026-12-21T12:00:00.000Z',
    hasData: true,
    availability: { up: true, lastSampleAt: null },
    stats: {
      activeSessions: stat(),
      blockedSessions: stat(),
      connections: stat({ unit: 'connections' }),
      connectionsUsableMax: stat({ unit: 'connections' }),
      connectionUsage: stat({ unit: 'ratio' }),
      cacheHitRatio: stat({ unit: 'ratio' }),
      cpuUsage: stat({ unit: 'ratio' }),
      deadlocks: { total: null },
      ...stats,
    },
    series: {
      sessions: [],
      connections: [],
      transactions: [],
      io: [],
      cache: [],
      cpu: [],
      deadlocks: [],
      size: [],
      batches: [],
      pageLife: [],
      ioLatency: [],
      standbyLag: [],
      logUsed: [],
      serverMemory: [],
    },
    previous: { transactions: [], connections: [] },
    statements: { windowMs: 3_600_000, items: [] },
    tables: [],
    backups: [],
    backupHistory: [],
    standbys: null,
    routines: null,
    databaseStates: [],
    ioByDatabase: [],
    logs: [],
    volumes: [],
    growth: null,
    waits: { classes: [], buckets: [], cells: [], top: [] },
    topDatabasesBySize: [],
    collectors: [],
    coverage: { expected: [], received: [], missing: [], ratio: 0 },
  } as InstanceDashboard;
}

describe('formatação dos widgets (E10-06)', () => {
  it('sem amostra mostra "sem dado", nunca zero', () => {
    expect(formatValue(null, 'count')).toBe(NO_DATA);
    expect(formatValue(Number.NaN, 'ratio')).toBe(NO_DATA);
    expect(formatValue(0, 'count')).toBe('0');
  });

  it('formata por unidade do catálogo', () => {
    expect(formatValue(0.805, 'ratio')).toBe('80,5%');
    expect(formatValue(1, 'bool')).toBe('sim');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1,5 KB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5 GB');
    expect(formatDurationMs(250)).toBe('250 ms');
    expect(formatDurationMs(1500)).toBe('1,5 s');
    expect(formatDurationMs(90_000)).toBe('1,5 min');
  });

  it('tendência compara o valor atual com o início da janela', () => {
    expect(trendOf(stat({ current: 5 }))).toBeNull();
    expect(trendOf(stat({ current: 5, first: 2 }))).toEqual({
      direction: 'up',
      text: '+3 desde o início do intervalo',
    });
    expect(trendOf(stat({ current: 0.4, first: 0.6, unit: 'ratio' }))?.text).toBe(
      '−20 p.p. desde o início do intervalo',
    );
    expect(trendOf(stat({ current: 2, first: 2 }))?.direction).toBe('flat');
  });

  it('capacidade de conexões usa db_connections_usable_max e é honesta com limite 0', () => {
    expect(connectionCapacityText(dashboard())).toBe(NO_DATA);
    expect(
      connectionCapacityText(
        dashboard({
          connections: stat({ current: 80, unit: 'connections' }),
          connectionsUsableMax: stat({ current: 100, unit: 'connections' }),
        }),
      ),
    ).toBe('80 de 100 utilizáveis');
    expect(
      connectionCapacityText(
        dashboard({
          connections: stat({ current: 12, unit: 'connections' }),
          connectionsUsableMax: stat({ current: 0, unit: 'connections' }),
        }),
      ),
    ).toBe('sem limite configurado no banco');
    expect(
      connectionCapacityText(dashboard({ connections: stat({ current: 3, unit: 'connections' }) })),
    ).toBe('3 abertas; limite ainda não informado');
  });

  it('cobertura e coletores', () => {
    expect(coverageText({ expected: [], received: [], missing: [], ratio: 0 })).toMatch(/Nenhuma/);
    expect(
      coverageText({
        expected: ['db_up', 'db_active_sessions'],
        received: ['db_up'],
        missing: ['db_active_sessions'],
        ratio: 0.5,
      }),
    ).toBe('1 de 2 métricas recebidas no intervalo (50%).');
    expect(collectorLabel('sqlserver.waits')).toBe('Esperas (sqlserver.waits)');
    expect(collectorLabel('postgresql.statements')).toBe(
      'Duração média das consultas (postgresql.statements)',
    );
    expect(collectorLabel('desconhecido')).toBe('desconhecido');
  });

  it('top N calcula a proporção relativa ao maior', () => {
    expect(
      topNRows([
        { label: 'a', value: 10 },
        { label: 'b', value: 5 },
      ]),
    ).toEqual([
      { label: 'a', value: 10, share: 1 },
      { label: 'b', value: 5, share: 0.5 },
    ]);
    expect(topNRows([{ label: 'z', value: 0 }])[0]?.share).toBe(0);
  });
});

describe('opções do ECharts', () => {
  const series = [
    {
      key: 'active',
      label: 'Ativas',
      unit: 'count' as const,
      points: [
        [0, 1],
        [60_000, null],
        [120_000, 4],
      ] as [number, number | null][],
    },
  ];

  it('série temporal mantém buracos de coleta e usa o tema', () => {
    const opt = timeSeriesOption(series, DEFAULT_THEME);
    expect(opt.series).toHaveLength(1);
    expect(opt.series[0]).toMatchObject({ type: 'line', connectNulls: false, name: 'Ativas' });
    expect(opt.series[0]?.data[1]).toEqual([60_000, null]);
    expect(opt.color).toEqual(DEFAULT_THEME.series);
    expect(opt.animation).toBe(false);
    // Contagem: marcas inteiras; proporção pode ter fração.
    expect(opt.yAxis).toMatchObject({ minInterval: 1 });
    expect(timeSeriesOption([{ ...series[0]!, unit: 'ratio' }], DEFAULT_THEME).yAxis).toMatchObject(
      { minInterval: 0 },
    );
    expect(seriesSummary(series[0]!)).toBe('Ativas: último 4, máximo 4.');
    // 30 dias: o ponto é o pico do dia, então não se fala em "último".
    expect(
      seriesSummary({
        ...series[0]!,
        points: [
          [0, 3],
          [86_400_000, null],
          [172_800_000, 9],
        ],
      }),
    ).toBe('Ativas: de 3 a 9 no gráfico.');
    expect(seriesSummary({ ...series[0]!, points: [[0, null]] })).toBe(
      `Ativas: ${NO_DATA} no intervalo.`,
    );
  });

  it('mapa de calor de waits usa as células da API e escala pelo maior valor', () => {
    const opt = waitHeatmapOption(
      {
        classes: ['Lock', 'IO'],
        buckets: [0, 60_000],
        cells: [
          [0, 0, 100],
          [1, 1, 10],
        ],
        top: [],
      },
      DEFAULT_THEME,
    );
    expect(opt.yAxis.data).toEqual(['Lock', 'IO']); // classe desconhecida aparece como veio
    expect(opt.xAxis.data).toHaveLength(2);
    expect(opt.visualMap.max).toBe(100);
    expect(opt.series[0]?.data).toHaveLength(2);
    expect(opt.tooltip.formatter({ value: [0, 0, 100] })).toContain('Lock');
    const empty = waitHeatmapOption(
      { classes: [], buckets: [], cells: [], top: [] },
      DEFAULT_THEME,
    );
    expect(empty.visualMap.max).toBe(1);
  });
});

describe('widgets (render)', () => {
  it('StatWidget sem dado mostra estado vazio, sem tendência', () => {
    const html = renderToStaticMarkup(<StatWidget title="Sessões ativas" stat={stat()} />);
    expect(html).toContain('Sessões ativas');
    expect(html).toContain('stat-value is-empty');
    expect(html).toContain(NO_DATA);
    expect(html).not.toContain('stat-trend');
  });

  it('StatWidget com dado mostra valor e tendência; a hora só quando o número ficou para trás', () => {
    const html = renderToStaticMarkup(
      <StatWidget
        title="Sessões ativas"
        stat={stat({ current: 7, first: 3, lastSampleAt: new Date().toISOString() })}
      />,
    );
    expect(html).toContain('>7<');
    expect(html).toContain('trend-up');
    expect(html).toContain('+4 desde o início do intervalo');
    expect(html).not.toContain('Último dado');
    const old = new Date(Date.now() - 12 * 60_000).toISOString();
    expect(
      renderToStaticMarkup(
        <StatWidget title="Sessões ativas" stat={stat({ current: 7, lastSampleAt: old })} />,
      ),
    ).toMatch(/Último dado.*há 12 min/);
  });

  it('TopNWidget lista itens com barras ou mostra o texto vazio', () => {
    const html = renderToStaticMarkup(
      <TopNWidget
        title="Maiores bancos"
        items={[
          { label: 'erp', value: 2048 },
          { label: 'rh', value: 1024 },
        ]}
        format={formatBytes}
        empty="Nenhum tamanho recebido."
      />,
    );
    expect(html).toContain('erp');
    expect(html).toContain('2 KB');
    expect(html).toContain('width:100%');
    expect(html).toContain('width:50%');
    const vazio = renderToStaticMarkup(
      <TopNWidget title="X" items={[]} format={String} empty="Nenhum tamanho recebido." />,
    );
    expect(vazio).toContain('Nenhum tamanho recebido.');
    expect(vazio).not.toContain('<ol');
  });

  it('diferença invisível é "estável", e 99,96% não vira 100%', () => {
    const stat = { current: 0.99996, first: 1, min: null, max: null, unit: 'ratio' } as never;
    expect(trendOf(stat)).toEqual({ direction: 'flat', text: 'estável no intervalo' });
    expect(formatValue(0.9996, 'ratio')).toBe('99,96%');
    expect(formatValue(0.999999, 'ratio')).toBe('99,99%');
    expect(formatValue(1, 'ratio')).toBe('100%');
  });

  it('FindingsListWidget: carregando, vazio e lista com link', () => {
    const base = '/orgs/o1';
    expect(renderToStaticMarkup(<FindingsListWidget items={null} base={base} />)).toContain(
      'Carregando',
    );
    expect(renderToStaticMarkup(<FindingsListWidget items={[]} base={base} />)).toContain(
      'Nenhum problema aberto',
    );
    const f: FindingSummary = {
      id: '00000000-0000-4000-8000-0000000000f1',
      instanceId: '00000000-0000-4000-8000-000000000001',
      instanceName: 'ERP',
      engine: 'sqlserver',
      ruleId: 'DB-004',
      ruleVersion: 1,
      title: 'Conexões perto do limite',
      summary: '',
      subject: 'instance',
      severity: 'HIGH',
      dimension: 'capacidade',
      status: 'OPEN',
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      occurrences: 1,
      resolvedAt: null,
    };
    const html = renderToStaticMarkup(<FindingsListWidget items={[f]} base={base} />);
    expect(html).toContain(`href="/orgs/o1/diagnosticos/${f.id}"`);
    expect(html).toContain('Conexões perto do limite');
    expect(html).toContain('DB-004');
    expect(
      renderToStaticMarkup(<FindingsListWidget items={null} base={base} error="Falhou." />),
    ).toContain('Falhou.');
  });
});
