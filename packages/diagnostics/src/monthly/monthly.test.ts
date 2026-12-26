import { monthlySummarySchema, plainFinding } from '@advisor/contracts';
import type { RawSeries } from '@advisor/telemetry';
import { describe, expect, it } from 'vitest';
import {
  attentionOf,
  buildMonthlySummary,
  measurableUntil,
  type OpenProblem,
  type SummaryBank,
  type SummaryInput,
} from './build';
import { dayOf, daysBetween, dayStart, monthOf, monthStart, nextDay } from './calendar';
import { type DayReading, readDay } from './day';

const H = 60 * 60_000;
const DAY = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

describe('calendário do resumo', () => {
  it('o mês vira à meia-noite de São Paulo, não à do UTC', () => {
    expect(iso(monthStart('2026-12'))).toBe('2026-12-01T03:00:00.000Z');
    expect(monthOf(Date.parse('2027-01-01T02:59:59Z'))).toBe('2026-12');
    expect(monthOf(Date.parse('2027-01-01T03:00:00Z'))).toBe('2027-01');
    expect(dayOf(Date.parse('2026-12-31T23:30:00Z'))).toBe('2026-12-31');
  });

  it('meses de 28, 30 e 31 dias e a virada do ano', () => {
    const days = (a: string, b: string) => daysBetween(`${a}-01`, `${b}-01`).length;
    expect(days('2027-02', '2027-03')).toBe(28);
    expect(days('2028-02', '2028-03')).toBe(29);
    expect(days('2026-11', '2026-12')).toBe(30);
    expect(days('2026-12', '2027-01')).toBe(31);
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
  });

  it('horário de verão: dias de 23 e 25 horas, sem buraco nem sobreposição', () => {
    // 2018-11-04 começou à 1h (a meia-noite não existiu); 2019-02-16 teve 25 horas.
    const length = (d: string) => (dayStart(nextDay(d)) - dayStart(d)) / H;
    expect(iso(dayStart('2018-11-04'))).toBe('2018-11-04T03:00:00.000Z');
    expect(length('2018-11-03')).toBe(24);
    expect(length('2018-11-04')).toBe(23);
    expect(length('2019-02-16')).toBe(25);
    for (const d of ['2018-11-03', '2018-11-04', '2019-02-16', '2019-02-17']) {
      expect(dayOf(dayStart(d))).toBe(d);
      expect(dayOf(dayStart(d) - 1)).not.toBe(d);
    }
  });

  it('um dia só pode ser lido 24 h depois de acabar', () => {
    const until = (s: string) => iso(measurableUntil(Date.parse(s), DAY));
    expect(until('2027-01-02T02:59:00Z')).toBe(iso(dayStart('2026-12-31')));
    expect(until('2027-01-02T03:00:00Z')).toBe(iso(monthStart('2027-01')));
  });
});

describe('leitura de um dia', () => {
  const start = dayStart('2026-12-10');
  const end = dayStart('2026-12-11');
  const series = (
    metric: RawSeries['metric'],
    from: number,
    to: number,
    v: (t: number) => number,
    labels: Record<string, string> = {},
    step = 60_000,
  ): RawSeries => {
    const samples = [];
    for (let t = from; t <= to; t += step) samples.push({ t, v: v(t) });
    return { metric, labels, samples };
  };
  const reader = (all: RawSeries[]) => async (metrics: readonly string[], a: number, b: number) =>
    all
      .filter((s) => metrics.includes(s.metric))
      .map((s) => ({ ...s, samples: s.samples.filter((p) => p.t >= a && p.t <= b) }));
  const read = (all: RawSeries[], fromMs = start) =>
    readDay(reader(all), { fromMs, endMs: end, intervalSeconds: 60 });
  const collector = { collector: 'postgresql.sessions' };

  it('queda, lacuna de coleta e tamanho; a meia-noite seguinte é do outro dia', async () => {
    const down = (t: number) => (t >= start + 2 * H && t < start + 3 * H ? 0 : 1);
    const d = await read([
      series('db_up', start, start + 12 * H, down),
      series('db_collector_up', start, start + 12 * H, () => 1, collector),
      series('db_up', end, end, () => 0),
      series('db_database_size_bytes', start, start + 12 * H, (t) => 100 + (t - start) / H, {
        database: 'erp',
      }),
    ]);
    expect(d.downMs).toBe(H);
    // Metade do dia sem coleta não vira queda nem tempo no ar.
    expect(d.observedMs / H).toBeCloseTo(12, 1);
    expect(d.lastSampleMs).toBe(start + 12 * H);
    expect(d.sizes).toEqual({ erp: [100, 112] });
    expect(d.backups).toBeNull();
  });

  it('sem nenhuma amostra: tudo vazio, nada estimado', async () => {
    expect(await read([])).toEqual({
      observedMs: 0,
      upSamples: 0,
      downMs: 0,
      lastSampleMs: null,
      sizes: {},
      backups: null,
    });
  });

  it('banco cadastrado no meio do dia só responde pelo que veio depois', async () => {
    const from = start + 18 * H;
    const d = await read(
      [
        series('db_up', from, end - 60_000, () => 1),
        series('db_collector_up', from, end - 60_000, () => 1, collector),
      ],
      from,
    );
    expect(d.observedMs).toBe(6 * H);
  });

  it('backup: a situação no fim do dia, pela mesma conta da DB-013', async () => {
    const at = (metric: RawSeries['metric'], v: number, database: string) =>
      series(metric, end - H, end - H, () => v, { database });
    const d = await read([
      at('db_backup_age_ms', 2 * H, 'erp'),
      at('db_backup_recorded', 1, 'erp'),
      at('db_backup_age_ms', 40 * DAY, 'crm'),
      at('db_backup_recorded', 0, 'crm'),
    ]);
    expect(d.backups).toEqual([
      { name: 'crm', state: 'missing' },
      { name: 'erp', state: 'ok' },
    ]);
  });
});

const START = monthStart('2026-12');
const END = monthStart('2027-01');
const day = (over: Partial<DayReading> = {}): DayReading => ({
  observedMs: DAY,
  upSamples: 1440,
  downMs: 0,
  lastSampleMs: null,
  sizes: {},
  backups: null,
  ...over,
});
const allDays = daysBetween('2026-12-01', '2027-01-01');
const bank = (over: Partial<SummaryBank> = {}): SummaryBank => ({
  id: '0193f6a0-1111-7222-8333-000000000001',
  name: 'ERP',
  engine: 'postgresql',
  environment: 'production',
  createdMs: START - 90 * DAY,
  days: new Map(allDays.map((d) => [d, day()])),
  ...over,
});
const build = (over: Partial<SummaryInput> = {}) =>
  buildMonthlySummary({
    month: '2026-12',
    organizationName: 'Acme',
    closed: true,
    generatedAt: new Date(END + DAY),
    startMs: START,
    endMs: END,
    measuredUntilMs: END,
    banks: [bank()],
    problems: { opened: 0, resolved: 0, openAtEnd: 0, meanResolveMs: null, suppressed: 0 },
    open: [],
    previous: null,
    ...over,
  });
const problem = (over: Partial<OpenProblem> = {}): OpenProblem => ({
  id: '0193f6c2-0000-7000-8000-000000000001',
  ruleId: 'DB-013',
  title: 'Backup',
  summary: 's',
  subject: 'erp',
  recommendation: 'Faça um backup completo.',
  severity: 'HIGH',
  where: 'ERP',
  firstSeenAt: '2026-12-05T12:00:00.000Z',
  acknowledged: false,
  ...over,
});

describe('montagem do resumo', () => {
  it('mês inteiro com uma queda; o contrato aceita o resultado', () => {
    const days = new Map(allDays.map((d) => [d, day()]));
    days.set('2026-12-10', day({ downMs: 2 * H }));
    const s = build({ banks: [bank({ days })] });
    expect(monthlySummarySchema.parse(s)).toEqual(s);
    expect(s.banks[0]).toMatchObject({
      addedOn: null,
      coverage: { level: 'good', ratio: 1, unreadDays: 0 },
      uptime: { downMs: 2 * H },
    });
    expect(s.banks[0]!.uptime!.ratio).toBeCloseTo(1 - 2 / (31 * 24), 8);
    expect(s.totals).toMatchObject({ downMs: 2 * H, complete: true, banks: 1 });
  });

  it('agente sem sinal: o tempo no ar é só do que foi visto, e a cobertura diz quanto', () => {
    const seen = new Set(allDays.slice(0, 20));
    const s = build({
      banks: [
        bank({
          days: new Map(
            allDays.map((d) => [
              d,
              seen.has(d)
                ? day({ lastSampleMs: dayStart(nextDay(d)) - 60_000 })
                : day({ observedMs: 0, upSamples: 0 }),
            ]),
          ),
        }),
      ],
    });
    expect(s.banks[0]!.coverage).toMatchObject({ level: 'partial', unreadDays: 0 });
    expect(s.banks[0]!.coverage.ratio).toBeCloseTo(20 / 31, 6);
    expect(s.banks[0]!.coverage.lastSampleAt).toBe('2026-12-21T02:59:00.000Z');
    expect(s.banks[0]!.uptime).toEqual({ ratio: 1, downMs: 0 });
    expect(s.totals.complete).toBe(false);
  });

  it('nenhuma coleta: sem porcentagem, sem tamanho, sem backup', () => {
    const s = build({ banks: [bank({ days: new Map() })] });
    expect(s.banks[0]).toMatchObject({
      coverage: { level: 'none', observedMs: 0, unreadDays: 31, lastSampleAt: null },
      uptime: null,
      size: null,
      backups: null,
    });
    expect(s.totals).toMatchObject({ downMs: null, uptimeRatio: null, sizeBytes: null });
  });

  it('banco novo no meio do mês é cobrado só pelo tempo em que existiu', () => {
    const createdMs = dayStart('2026-12-22') + 12 * H;
    const days = new Map(daysBetween('2026-12-22', '2027-01-01').map((d) => [d, day()]));
    days.set('2026-12-22', day({ observedMs: 12 * H }));
    const b = build({ banks: [bank({ createdMs, days })] }).banks[0]!;
    expect(b.addedOn).toBe('2026-12-22');
    expect(b.coverage).toMatchObject({ level: 'good', ratio: 1, unreadDays: 0 });
  });

  it('crescimento: banco de dados criado no mês não conta o tamanho inicial', () => {
    const days = new Map([
      ['2026-12-01', day({ sizes: { erp: [100, 110] } })],
      ['2026-12-15', day({ sizes: { erp: [150, 150], novo: [1000, 1000] } })],
      ['2026-12-31', day({ sizes: { erp: [190, 200], novo: [1000, 1005] } })],
    ]);
    expect(build({ banks: [bank({ days })] }).banks[0]!.size).toEqual({
      bytes: 1205,
      day: '2026-12-31',
      growthBytes: 105,
      since: '2026-12-01',
    });
    const one = new Map([['2026-12-31', day({ sizes: { erp: [190, 200] } })]]);
    expect(build({ banks: [bank({ days: one })] }).banks[0]!.size!.growthBytes).toBeNull();
  });

  it('backup: a última verificação do mês e quantos dias falharam', () => {
    const days = new Map([
      ['2026-12-01', day({ backups: [{ name: 'erp', state: 'late' }] })],
      [
        '2026-12-20',
        day({
          backups: [
            { name: 'a', state: 'ok' },
            { name: 'b', state: 'new' },
            { name: 'c', state: 'late' },
            { name: 'd', state: 'missing' },
          ],
        }),
      ],
      ['2026-12-21', day()],
    ]);
    expect(build({ banks: [bank({ days })] }).banks[0]!.backups).toEqual({
      day: '2026-12-20',
      total: 4,
      ok: 1,
      fresh: 1,
      worst: [
        { name: 'd', state: 'missing' },
        { name: 'c', state: 'late' },
      ],
      daysChecked: 2,
      daysBad: 2,
    });
  });

  it('compara só mês encerrado, com os números do retrato anterior', () => {
    const november = build({ month: '2026-11' });
    expect(build({ previous: november }).previous).toEqual({
      month: '2026-11',
      ...november.totals,
    });
    expect(build({ previous: november, closed: false }).previous).toBeNull();
    expect(build().previous).toBeNull();
  });

  it('três pontos de atenção: o mesmo problema em vários bancos conta uma vez', () => {
    const list = [
      problem({ where: 'A', severity: 'CRITICAL', acknowledged: true }),
      ...['B', 'C', 'D', 'D'].map((where) => problem({ where })),
      problem({ ruleId: 'DB-012', where: 'A', firstSeenAt: '2026-10-01T00:00:00.000Z' }),
      problem({ ruleId: 'DB-008', where: 'A', severity: 'MEDIUM' }),
      problem({ ruleId: 'DB-009', where: 'A', severity: 'MEDIUM' }),
    ];
    const a = attentionOf(list);
    expect(a.map((x) => x.title)).toEqual(
      ['DB-013', 'DB-012', 'DB-008'].map((ruleId) => plainFinding(problem({ ruleId })).title),
    );
    expect(a[0]).toMatchObject({
      where: ['A', 'B', 'C'],
      more: 1,
      severity: 'CRITICAL',
      acknowledged: false,
      action: 'Faça um backup completo.',
    });
    expect(attentionOf([])).toEqual([]);
  });
});
