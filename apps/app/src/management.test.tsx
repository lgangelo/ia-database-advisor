import type {
  FindingSummary,
  GlobalDashboard,
  ManagementOverview,
  ManagementSystem,
} from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ManagementWidget } from '@/components/dashboards/ManagementWidgets';
import { bytesFormatter, topNRows } from '@/lib/dashboard';
import {
  bankSlices,
  change,
  daysText,
  deadlineOf,
  decisions,
  filteredSummary,
  forecastText,
  growthText,
  managementPeriod,
  protection,
  spaceShare,
} from '@/lib/management';
import type { OrgSummary } from '@/lib/summary';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const system = (name: string, x: Partial<ManagementSystem> = {}): ManagementSystem => ({
  id: name,
  name,
  engine: 'sqlserver',
  environment: 'production',
  days: ['ok', 'ok'],
  affectedMs: 0,
  downMs: 0,
  sizeBytes: null,
  backups: null,
  ...x,
});
const overview = (x: Partial<ManagementOverview> = {}): ManagementOverview => ({
  period: '7d',
  startMs: 0,
  endMs: 7 * DAY,
  generatedAt: '2026-12-25T12:00:00Z',
  metricsAvailable: true,
  systems: [],
  urgent: [],
  problems: { opened: [], resolved: [], meanResolveMs: null, previous: null },
  storage: [],
  disks: [],
  ...x,
});
const summary = (x: Partial<OrgSummary> = {}): OrgSummary => ({
  level: 'ok',
  headline: 'Tudo certo',
  detail: '',
  banks: [],
  healthy: 0,
  items: [],
  suggestions: 0,
  servers: null,
  last24h: null,
  ...x,
});
const item = (key: string, level: 'problem' | 'attention') => ({
  key,
  level,
  title: key,
  meaning: '',
  where: 'erp',
  technical: null,
  also: null,
  since: null,
  href: '',
});

const sql = { logIntervalMs: null, intervalMs: null, lastRunOk: null };

describe('painel de gestão', () => {
  it('backup: pior primeiro, e sistema sem verificação não entra como em dia', () => {
    const p = protection(
      overview({
        systems: [
          system('erp', {
            backups: [
              { database: 'ok', recorded: true, ageMs: HOUR, logAgeMs: null, ...sql },
              { database: 'velho', recorded: true, ageMs: 9 * DAY, logAgeMs: null, ...sql },
              { database: 'nunca', recorded: false, ageMs: 35 * DAY, logAgeMs: null, ...sql },
              { database: 'novo', recorded: false, ageMs: HOUR, logAgeMs: null, ...sql },
            ],
          }),
          system('folha'),
        ],
      }),
    );
    expect([p.ok, p.total, p.unchecked]).toEqual([1, 4, ['folha']]);
    expect(p.worst.map((w) => [w.database, w.text])).toEqual([
      ['nunca', 'perderia tudo'],
      ['velho', 'perderia 9 d de dados'],
    ]);
    expect(p.slices.map((s) => [s.key, s.value])).toEqual([
      ['ok', 1],
      ['missing', 2],
      ['new', 1],
    ]);
  });

  it('decisões: grave com prazo primeiro; disco só quando enche em até 30 dias', () => {
    const disk = { agentId: 'a', agentName: 'srv', sizeBytes: 100, usedBytes: 80 };
    const list = decisions(
      summary({ items: [item('a', 'problem'), item('b', 'problem'), item('c', 'attention')] }),
      {
        total: 1,
        items: [
          { id: 'b', status: 'ACKNOWLEDGED', summary: 'x, enche em cerca de 3 dias.' },
        ] as FindingSummary[],
      },
      overview({
        disks: [
          { ...disk, mount: '/', fullInMs: 5 * DAY },
          { ...disk, mount: '/longe', fullInMs: 90 * DAY },
          { ...disk, mount: '/parado', fullInMs: null },
        ],
      }),
    );
    expect(list.map((d) => d.key)).toEqual(['b', 'a', 'disco-a-/', 'c']);
    expect(list[0]).toMatchObject({ deadline: '3 dias', acknowledged: true });
  });

  it('lê o prazo do texto da regra DB-012', () => {
    expect(deadlineOf({ summary: '(1,6 GiB por dia), enche em cerca de 15 h.' })).toBe('15 h');
    expect(deadlineOf({ summary: 'sem previsão' })).toBeNull();
  });

  it('espaço: três maiores e o resto em Outros', () => {
    const r = spaceShare(
      overview({
        systems: [...[5, 9, 1, 7, 2].map((v) => system(`s${v}`, { sizeBytes: v })), system('sem')],
      }),
    );
    expect(r.slices.map((s) => [s.label, s.value])).toEqual([
      ['s9', 9],
      ['s7', 7],
      ['s5', 5],
      ['Outros 2', 3],
    ]);
    expect(r.unknown).toBe(1);
  });

  it('textos não inventam: dia sem coleta, comparação e crescimento', () => {
    expect(daysText(['no_data', 'no_data'])).toBe('sem informação no período');
    expect(daysText(['no_data', 'down', 'ok'])).toBe('1 de 2 dias com problema');
    expect(change(1, null, String, true)).toBeNull();
    expect(change(1, 3, String, true)).toMatchObject({ tone: 'ok' });
    expect(change(5, 3, String, true)).toMatchObject({ tone: 'bad' });
    expect(growthText([[DAY, null]])).toBe('O tamanho dos bancos ainda não chegou.');
    expect(managementPeriod('15m')).toBe('7d');
  });

  it('barra de porcentagem não enche com 42%', () => {
    expect(topNRows([{ label: 'a', value: 0.42 }], 1)[0]!.share).toBe(0.42);
  });

  it('filtro: lista cortada não vira "nenhum problema"', () => {
    const g = {
      filters: { instanceId: 'x', environment: null },
      metricsAvailable: true,
      instances: [
        {
          instance: { id: 'x', agentId: 'a', name: 'erp' },
          health: 'up',
          collectorsFailing: 0,
          findings: { open: 1, bySeverity: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 } },
        },
      ],
    } as unknown as GlobalDashboard;
    expect(filteredSummary(g, { items: [], total: 150 }, null).level).toBe('problem');
  });

  it('blocos dizem que falta dado', () => {
    const data = {
      overview: overview({ systems: [system('erp')] }),
      overviewError: null,
      summary: summary(),
      summaryError: null,
      open: null,
    };
    const html = (type: 'org.mgmt_backups' | 'org.mgmt_disks') =>
      renderToStaticMarkup(<ManagementWidget type={type} data={data} base="/orgs/o" />);
    expect(html('org.mgmt_backups')).toContain('Nenhum backup verificado ainda');
    expect(html('org.mgmt_disks')).toContain('Nenhum servidor informou o disco');
  });
});

describe('formatos', () => {
  it('eixo de tamanho não repete a mesma marca', () => {
    const f = bytesFormatter(1.98 * 1024 ** 4, 2 * 1024 ** 4);
    expect(new Set([1.98, 1.985, 1.99, 2].map((v) => f(v * 1024 ** 4))).size).toBe(4);
  });

  it('previsão sai em dias inteiros', () => {
    expect(forecastText(20.8 * DAY)).toBe('21 dias');
    expect(forecastText(5 * HOUR)).toBe('5 h');
  });

  it('rosca de situação usa a regra da Visão geral', () => {
    const row = (health: string, HIGH: number) => ({
      health,
      collectorsFailing: 0,
      findings: { bySeverity: { CRITICAL: 0, HIGH, MEDIUM: 0, LOW: 0, INFO: 0 } },
    });
    const rows = [row('up', 1), row('up', 0), row('no_data', 0)];
    expect(bankSlices(rows as never).map((s) => [s.key, s.value])).toEqual([
      ['ok', 1],
      ['attention', 1],
      ['problem', 1],
    ]);
  });
});
