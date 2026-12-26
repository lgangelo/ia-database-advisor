import {
  type AgentSummary,
  type DatabaseInstance,
  type FindingSummary,
  managementOverviewSchema,
} from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { diskForecast, ManagementService, storageByDay, unionMs } from './management';
import type { RawSeries, RawSeriesQuery } from './query.service';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-25T12:00:00Z');
const ORG = '11111111-1111-4111-8111-111111111111';
const [ERP, WMS] = [
  '22222222-2222-4222-8222-222222222222',
  '22222222-2222-4222-8222-222222222223',
] as const;
const AGENT = '33333333-3333-4333-8333-333333333333';
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const bank = (id: string, x: Partial<DatabaseInstance> = {}): DatabaseInstance => ({
  id,
  agentId: AGENT,
  name: id === ERP ? 'erp' : 'wms',
  engine: 'sqlserver',
  environment: 'production',
  collectionIntervalSeconds: 60,
  createdAt: ago(100 * DAY),
  ...x,
});
let seq = 0;
const finding = (x: Partial<FindingSummary>): FindingSummary => ({
  id: `44444444-4444-4444-8444-${String(++seq).padStart(12, '0')}`,
  instanceId: ERP,
  instanceName: 'erp',
  engine: 'sqlserver',
  ruleId: 'DB-002',
  ruleVersion: 1,
  title: 't',
  summary: 's',
  subject: 'instance',
  severity: 'HIGH',
  dimension: 'concorrencia',
  status: 'OPEN',
  firstSeenAt: ago(2 * HOUR),
  lastSeenAt: ago(0),
  occurrences: 1,
  resolvedAt: null,
  ...(x.resolvedAt ? { status: 'RESOLVED' as const } : {}),
  ...x,
});
const agent = { id: AGENT, name: 'srv', os: 'linux', status: 'online' } as AgentSummary;
const series = (
  metric: RawSeries['metric'],
  labels: Record<string, string>,
  samples: [number, number][],
): RawSeries => ({ metric, labels, samples: samples.map(([t, v]) => ({ t, v })) });
const hourly = (from: number, v = 1) =>
  Array.from({ length: Math.floor((NOW - from) / HOUR) }, (_, i): [number, number] => [
    from + (i + 1) * HOUR,
    v,
  ]);

function service(x: {
  instances?: DatabaseInstance[];
  findings?: FindingSummary[];
  data?: Record<string, RawSeries[]>;
  disks?: RawSeries[];
  fail?: boolean;
}) {
  const calls: string[] = [];
  const read = async (scope: { instanceId: string }, q: RawSeriesQuery) => {
    calls.push(scope.instanceId);
    if (x.fail) throw new Error('fora');
    return (x.data?.[scope.instanceId] ?? []).filter((s) => q.metrics.includes(s.metric));
  };
  const svc = new ManagementService({
    instances: { listForOrg: async () => x.instances ?? [bank(ERP)] },
    agents: { list: async () => [agent] },
    findings: async () => x.findings ?? [],
    metrics: {
      sampledSeries: read,
      rawSeries: read,
      hostSampledSeries: async () => x.disks ?? [],
    } as never,
    hostMetricsEnabled: async () => true,
    clock: { now: () => new Date(NOW) },
  });
  return { svc, calls };
}

describe('contas do painel de gestão', () => {
  it('problemas ao mesmo tempo contam uma vez', () => {
    expect(
      unionMs([
        [0, 10],
        [5, 12],
        [20, 25],
        [21, 22],
      ]),
    ).toBe(17);
  });

  it('espaço repete a última medida e fica vazio antes da primeira', () => {
    const s = series('db_database_size_bytes', { database: 'a' }, [[2.5 * DAY, 10]]);
    expect(storageByDay([s], 0, 5)).toEqual([null, null, 10, 10, null]);
  });

  it('disco crescendo tem previsão; parado, com pouco histórico ou sumido não', () => {
    const disk = (mount: string, free: [number, number][]) => [
      series(
        'host_filesystem_size_bytes',
        { mount },
        free.map(([t]) => [t, 100]),
      ),
      series('host_filesystem_available_bytes', { mount }, free),
    ];
    const out = diskForecast(
      agent,
      [
        ...disk('/dados', [
          [NOW - 10 * DAY, 60],
          [NOW, 40],
        ]),
        ...disk('/', [
          [NOW - 10 * DAY, 60],
          [NOW, 60],
        ]),
        ...disk('/novo', [
          [NOW - DAY, 60],
          [NOW, 10],
        ]),
        ...disk('/removido', [
          [NOW - 10 * DAY, 60],
          [NOW - 5 * DAY, 10],
        ]),
      ],
      NOW,
    );
    expect(out.map((d) => [d.mount, d.fullInMs])).toEqual([
      ['/dados', 20 * DAY],
      ['/', null],
      ['/novo', null],
    ]);
  });

  it('disco aumentado no período: o ritmo conta só depois do aumento', () => {
    const [size, free] = [
      series('host_filesystem_size_bytes', { mount: '/' }, [
        [NOW - 9 * DAY, 100],
        [NOW - 4 * DAY, 200],
        [NOW, 200],
      ]),
      series('host_filesystem_available_bytes', { mount: '/' }, [
        [NOW - 9 * DAY, 10],
        [NOW - 4 * DAY, 100],
        [NOW, 80],
      ]),
    ];
    expect(diskForecast(agent, [size, free], NOW)[0]!.fullInMs).toBe(16 * DAY);
  });
});

describe('ManagementService', () => {
  it('pior situação de cada dia; dia sem coleta nunca vira "bem"', async () => {
    const { svc } = service({
      findings: [
        finding({ severity: 'MEDIUM', firstSeenAt: ago(3.5 * DAY), resolvedAt: ago(3.4 * DAY) }),
        finding({ ruleId: 'DB-001', firstSeenAt: ago(1.5 * DAY), resolvedAt: ago(1.4 * DAY) }),
        finding({ firstSeenAt: ago(2 * HOUR) }),
        finding({ firstSeenAt: ago(HOUR) }),
        finding({ firstSeenAt: ago(5 * DAY), status: 'SUPPRESSED' }),
      ],
      data: { [ERP]: [series('db_up', {}, hourly(NOW - 5 * DAY))] },
    });
    const r = await svc.get(ORG, '7d');
    expect(managementOverviewSchema.safeParse(r).error).toBeUndefined();
    const [erp] = r.systems;
    expect(erp!.days).toEqual(['no_data', 'no_data', 'ok', 'attention', 'ok', 'down', 'problem']);
    expect(erp!.affectedMs).toBeCloseTo(0.1 * DAY + 2 * HOUR, -1);
    expect(erp!.downMs).toBeCloseTo(0.1 * DAY, -1);
    expect(r.urgent).toHaveLength(2);
    expect(erp!.backups).toBeNull();
  });

  it('abertos, resolvidos, tempo médio e comparação só com histórico suficiente', async () => {
    const findings = [
      finding({ firstSeenAt: ago(2 * DAY), resolvedAt: ago(DAY), status: 'RESOLVED' }),
      finding({ firstSeenAt: ago(9 * DAY), resolvedAt: ago(8 * DAY), status: 'RESOLVED' }),
      finding({ firstSeenAt: ago(DAY / 2), severity: 'LOW' }),
    ];
    const p = (await service({ findings }).svc.get(ORG, '7d')).problems;
    expect(p.opened.reduce((a, b) => a + b, 0)).toBe(1);
    expect(p.resolved.reduce((a, b) => a + b, 0)).toBe(1);
    expect(p.meanResolveMs).toBe(DAY);
    expect(p.previous).toEqual({ opened: 1, resolved: 1, affectedMs: DAY });
    const recent = service({ findings, instances: [bank(ERP, { createdAt: ago(10 * DAY) })] });
    expect((await recent.svc.get(ORG, '7d')).problems.previous).toBeNull();
  });

  it('filtro usa a mesma leitura e tira os outros bancos de tudo', async () => {
    const { svc, calls } = service({
      instances: [bank(ERP), bank(WMS, { environment: 'staging', agentId: ORG })],
      findings: [finding({ instanceId: WMS })],
      data: {
        [ERP]: [series('db_database_size_bytes', { database: 'a' }, [[NOW - HOUR, 5]])],
        [WMS]: [series('db_database_size_bytes', { database: 'b' }, [[NOW - HOUR, 7]])],
      },
    });
    expect((await svc.get(ORG, '7d')).storage.at(-1)![1]).toBe(12);
    const n = calls.length;
    const r = await svc.get(ORG, '7d', { environment: 'production' });
    expect(calls.length).toBe(n);
    expect(r.systems.map((s) => s.name)).toEqual(['erp']);
    expect(r.urgent).toEqual([]);
    expect(r.storage.at(-1)![1]).toBe(5);
  });

  it('métricas fora do ar: avisa e mantém os problemas', async () => {
    const r = await service({ fail: true, findings: [finding({})] }).svc.get(ORG, '7d');
    expect(r.metricsAvailable).toBe(false);
    expect(r.urgent).toHaveLength(1);
    expect(r.systems[0]!.days.slice(0, 6)).toEqual(new Array(6).fill('no_data'));
    expect(r.systems[0]!.sizeBytes).toBeNull();
  });
});
