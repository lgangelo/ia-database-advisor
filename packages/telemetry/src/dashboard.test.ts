import type { DatabaseInstance } from '@advisor/contracts';
import { AppError, FixedClock } from '@advisor/core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  buildInstanceDashboard,
  counterIncreaseBuckets,
  counterRateBuckets,
  DASHBOARD_QUERY_MAX_RANGE_MS,
  gaugeBuckets,
  GlobalDashboardService,
  InstanceDashboardService,
  DASHBOARD_CACHE_MS,
  makeBuckets,
  MemoryMetricsReader,
  MetricsQueryService,
  type RawSeries,
  type VmExportLine,
} from './index';

const ORG_A = '0193f6c2-0000-7000-8000-00000000000a';
const ORG_B = '0193f6c2-0000-7000-8000-00000000000b';
const INST_A = '0193f6a0-1111-7222-8333-00000000000a';
const INST_B = '0193f6a0-1111-7222-8333-00000000000b';
const NOW = Date.parse('2026-12-21T12:00:00Z');

const instance = (
  id: string,
  engine: DatabaseInstance['engine'] = 'postgresql',
): DatabaseInstance => ({
  id,
  agentId: '0193f6a0-2222-7222-8333-000000000001',
  name: 'erp-prod',
  engine,
  environment: 'production',
  collectionIntervalSeconds: 60,
  createdAt: '2026-12-01T00:00:00.000Z',
});

const raw = (
  metric: RawSeries['metric'],
  labels: Record<string, string>,
  samples: [number, number][],
): RawSeries => ({
  metric,
  labels,
  samples: samples.map(([t, v]) => ({ t, v })),
});

describe('agrupamento em intervalos', () => {
  const b = makeBuckets(60_000, 60_000, 6); // 6 intervalos de 10 s, de 0 a 60 s

  it('intervalos alinhados ao passo', () => {
    expect(b).toEqual({ startMs: 0, endMs: 60_000, stepMs: 10_000, count: 6 });
    expect(makeBuckets(61_000, 60_000, 6).endMs).toBe(70_000);
  });

  it('gauge: último valor de cada série no intervalo, somado entre séries; sem amostra → null', () => {
    const out = gaugeBuckets(
      [
        raw('db_active_sessions', { database: 'a' }, [
          [1000, 2],
          [9000, 3],
          [25_000, 1],
        ]),
        raw('db_active_sessions', { database: 'b' }, [[5000, 4]]),
      ],
      b,
    );
    expect(out).toEqual([7, null, 1, null, null, null]);
  });

  it('taxa: usa o tempo entre as amostras, não a largura do intervalo', () => {
    // Coleta a cada 20 s em intervalos de 10 s: 2 por segundo em todos os pontos medidos.
    const every20 = raw('db_deadlocks_total', {}, [
      [-5000, 0],
      [15_000, 40],
      [35_000, 80],
    ]);
    const perSec = counterRateBuckets([every20], b).map((v) => (v === null ? null : v * 1000));
    expect(perSec).toEqual([2, 2, 2, 2, null, null]);
  });

  it('contador: aumento por intervalo, reinício conta o valor novo inteiro', () => {
    const out = counterIncreaseBuckets(
      [
        raw('db_deadlocks_total', {}, [
          [-5000, 10],
          [5000, 12],
          [15_000, 15],
          [25_000, 2],
        ]),
      ],
      b,
    );
    // -5 s fica fora, mas serve de base para o primeiro aumento (12 - 10).
    expect(out).toEqual([2, 3, 2, null, null, null]);
  });
});

describe('buildInstanceDashboard', () => {
  const b = makeBuckets(NOW, 60 * 60_000);
  const t = (minAgo: number) => NOW - minAgo * 60_000;

  it('bancos fora de ONLINE, e os que saíram da lista na última coleta', () => {
    const state = (database: string, ...s: [number, number][]) =>
      raw('db_database_state', { database }, s);
    const d = buildInstanceDashboard(
      instance(INST_A, 'sqlserver'),
      '1h',
      b,
      [
        state('erp', [t(2), 0], [t(1), 4]),
        state('master', [t(2), 0], [t(1), 0]),
        state('sumiu', [t(2), 0]),
        state('voltou', [t(2), 4], [t(1), 0]),
      ],
      new Date(NOW),
    );
    expect(d.databaseStates).toEqual([
      { database: 'erp', state: 4, lastSeenAt: new Date(t(1)).toISOString() },
      { database: 'sumiu', state: null, lastSeenAt: new Date(t(2)).toISOString() },
    ]);
  });

  it('sem nenhuma amostra: hasData false, tudo null, cobertura zero — nada inventado', () => {
    const d = buildInstanceDashboard(instance(INST_A), '1h', b, [], new Date(NOW));
    expect(d.hasData).toBe(false);
    expect(d.availability).toEqual({ up: null, lastSampleAt: null });
    expect(d.stats.activeSessions.current).toBeNull();
    expect(d.stats.deadlocks.total).toBeNull();
    expect(d.collectors).toEqual([]);
    expect(d.coverage.received).toEqual([]);
    expect(d.coverage.ratio).toBe(0);
    expect(d.series.sessions[0]!.points.every(([, v]) => v === null)).toBe(true);
    expect(d.series.sessions[0]!.points).toHaveLength(60);
  });

  it('sessões, locks, capacidade com db_connections_usable_max, waits, coletores e cobertura', () => {
    const d = buildInstanceDashboard(
      instance(INST_A),
      '1h',
      b,
      [
        raw('db_up', {}, [
          [t(10), 0],
          [t(1), 1],
        ]),
        raw('db_active_sessions', { database: 'erp' }, [
          [t(30), 4],
          [t(1), 6],
        ]),
        raw('db_blocked_sessions', { database: 'erp' }, [[t(1), 2]]),
        raw('db_connections_total', {}, [
          [t(30), 40],
          [t(1), 80],
        ]),
        raw('db_connections_usable_max', {}, [
          [t(30), 100],
          [t(1), 100],
        ]),
        raw('db_deadlocks_total', {}, [
          [t(50), 5],
          [t(20), 7],
        ]),
        raw('db_wait_duration_ms', { wait_class: 'Lock' }, [
          [t(3), 1000],
          [t(2), 7000],
        ]),
        raw('db_wait_duration_ms', { wait_class: 'IO' }, [
          [t(3), 500],
          [t(2), 1100],
        ]),
        raw('db_database_size_bytes', { database: 'erp' }, [[t(1), 5e9]]),
        raw('db_database_size_bytes', { database: 'bi' }, [[t(1), 9e9]]),
        raw('db_collector_up', { collector: 'postgresql.sessions' }, [
          [t(5), 0],
          [t(1), 1],
        ]),
        raw('db_collector_up', { collector: 'postgresql.size' }, [[t(1), 0]]),
      ],
      new Date(NOW),
    );
    expect(d.hasData).toBe(true);
    expect(d.availability.up).toBe(true);
    expect(d.stats.activeSessions).toMatchObject({ current: 6, first: 4, unit: 'sessions' });
    expect(d.stats.blockedSessions.current).toBe(2);
    expect(d.stats.connections.current).toBe(80);
    expect(d.stats.connectionsUsableMax.current).toBe(100);
    expect(d.stats.connectionUsage).toMatchObject({ current: 0.8, first: 0.4 });
    expect(d.stats.deadlocks.total).toBe(2);
    expect(d.waits.classes).toEqual(['Lock', 'IO']);
    expect(d.waits.top).toEqual([
      { label: 'Lock', value: 6000 },
      { label: 'IO', value: 600 },
    ]);
    // 6000 ms de espera num intervalo de 60 s = 100 ms por segundo.
    expect(d.waits.cells).toContainEqual([58, 0, 100]);
    expect(d.topDatabasesBySize.map((x) => x.label)).toEqual(['bi', 'erp']);
    expect(d.collectors).toEqual([
      expect.objectContaining({
        collector: 'postgresql.sessions',
        up: true,
        failures: 1,
        samples: 2,
      }),
      expect.objectContaining({ collector: 'postgresql.size', up: false, failures: 1 }),
    ]);
    expect(d.coverage.received).toContain('db_connections_usable_max');
    expect(d.coverage.missing).toContain('db_cpu_usage_ratio');
  });

  it('SQL Server com limite 0 (sem limite configurado): uso de conexões fica null', () => {
    const d = buildInstanceDashboard(
      instance(INST_A, 'sqlserver'),
      '1h',
      b,
      [
        raw('db_connections_total', {}, [[t(1), 80]]),
        raw('db_connections_usable_max', {}, [[t(1), 0]]),
      ],
      new Date(NOW),
    );
    expect(d.stats.connectionsUsableMax.current).toBe(0);
    expect(d.stats.connectionUsage.current).toBeNull();
  });

  it('cobertura só conta métricas que a engine coleta', () => {
    const d = buildInstanceDashboard(instance(INST_A, 'oracle'), '1h', b, [], new Date(NOW));
    expect(d.coverage.expected).not.toContain('db_connections_usable_max');
  });
});

/** Pool falso com o efeito do RLS (igual ao de query.test.ts). */
function fakePool(owner: Record<string, string>) {
  let org = '';
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      if (/set_config\('app.org_id'/.test(text)) org = String(params[0]);
      if (/FROM database_instances/.test(text)) {
        const id = String(params[0]);
        return { rows: owner[id] === org ? [{ id }] : [] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const line = (org: string, inst: string, name: string, t: number, v: number): VmExportLine => ({
  metric: { __name__: name, organization_id: org, agent_id: 'x', instance_id: inst },
  timestamps: [t],
  values: [v],
});

describe('InstanceDashboardService', () => {
  function setup(
    reader = new MemoryMetricsReader([
      line(ORG_A, INST_A, 'db_active_sessions', NOW - 60_000, 3),
      line(ORG_B, INST_B, 'db_active_sessions', NOW - 60_000, 99),
    ]),
  ) {
    const owner: Record<string, string> = { [INST_A]: ORG_A, [INST_B]: ORG_B };
    const clock = new FixedClock(new Date(NOW).toISOString());
    const service = new InstanceDashboardService({
      instances: {
        get: async (orgId, instanceId) => {
          if (owner[instanceId] !== orgId) throw new AppError('not_found', 'NOT_FOUND', 'x');
          return instance(instanceId);
        },
      },
      metrics: new MetricsQueryService({
        pool: fakePool(owner),
        reader,
        maxRangeMs: DASHBOARD_QUERY_MAX_RANGE_MS,
      }),
      clock,
    });
    return { service, reader, clock };
  }

  it('lê só o escopo do banco da organização', async () => {
    const { service, reader } = setup();
    const d = await service.get(ORG_A, INST_A, '1h');
    expect(d.stats.activeSessions.current).toBe(3);
    expect(reader.selectors[0]).toContain(`organization_id="${ORG_A}",instance_id="${INST_A}"`);
  });

  it('isolamento: banco de outra organização → 404 sem consultar o VictoriaMetrics', async () => {
    const { service, reader } = setup();
    await expect(service.get(ORG_A, INST_B, '1h')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reader.selectors).toHaveLength(0);
  });

  it('janela de 24 h cabe no limite do serviço de consulta', async () => {
    const { service } = setup();
    await expect(service.get(ORG_A, INST_A, '24h')).resolves.toMatchObject({ hasData: true });
  });

  it('cache curto: pedidos seguidos ou simultâneos leem uma vez, por intervalo, até expirar', async () => {
    const { service, reader, clock } = setup();
    await Promise.all([1, 2, 3].map(() => service.get(ORG_A, INST_A, '24h')));
    const once = reader.selectors.length;
    await service.get(ORG_A, INST_A, '24h');
    expect(reader.selectors).toHaveLength(once);
    await service.get(ORG_A, INST_A, '1h');
    expect(reader.selectors.length).toBeGreaterThan(once);
    const both = reader.selectors.length;
    // O cache não passa por cima da permissão: a outra organização continua em 404.
    await expect(service.get(ORG_B, INST_A, '24h')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    clock.advance(DASHBOARD_CACHE_MS['24h']);
    await service.get(ORG_A, INST_A, '24h');
    expect(reader.selectors.length).toBeGreaterThan(both);
  });

  it('erro não fica guardado no cache', async () => {
    let calls = 0;
    const { service } = setup({
      exportRaw: async () => {
        calls++;
        throw new Error('ECONNREFUSED');
      },
      selectors: [],
    } as unknown as MemoryMetricsReader);
    await expect(service.get(ORG_A, INST_A, '1h')).rejects.toThrow();
    const first = calls;
    await expect(service.get(ORG_A, INST_A, '1h')).rejects.toThrow();
    expect(calls).toBeGreaterThan(first);
  });

  it('VictoriaMetrics fora → 503 METRICS_UNAVAILABLE', async () => {
    const { service } = setup({
      exportRaw: async () => {
        throw new Error('ECONNREFUSED');
      },
      selectors: [],
    } as unknown as MemoryMetricsReader);
    await expect(service.get(ORG_A, INST_A, '1h')).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'METRICS_UNAVAILABLE',
    });
  });
});

describe('GlobalDashboardService (E10-04)', () => {
  const INST_A2 = '0193f6a0-1111-7222-8333-0000000000a2';
  const owner: Record<string, string> = { [INST_A]: ORG_A, [INST_A2]: ORG_A, [INST_B]: ORG_B };
  const byOrg: Record<string, DatabaseInstance[]> = {
    [ORG_A]: [instance(INST_A), { ...instance(INST_A2), name: 'erp-hml', environment: 'staging' }],
    [ORG_B]: [instance(INST_B)],
  };

  function setup(reader: MemoryMetricsReader, serverFindings = false) {
    const clock = new FixedClock(new Date(NOW).toISOString());
    const dashboard = new InstanceDashboardService({
      instances: { get: async () => instance(INST_A) },
      metrics: new MetricsQueryService({
        pool: fakePool(owner),
        reader,
        maxRangeMs: DASHBOARD_QUERY_MAX_RANGE_MS,
      }),
      clock,
    });
    const findingsCalls: string[] = [];
    const service = new GlobalDashboardService({
      instances: { listForOrg: async (orgId) => byOrg[orgId] ?? [] },
      dashboard,
      clock,
      findingsByServer: async (orgId) =>
        new Map(
          orgId === ORG_A && serverFindings
            ? [
                [
                  instance(INST_A).agentId,
                  { open: 1, bySeverity: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 } },
                ],
              ]
            : [],
        ),
      findingsByInstance: async (orgId) => {
        findingsCalls.push(orgId);
        return new Map(
          orgId === ORG_A
            ? [
                [
                  INST_A,
                  { open: 2, bySeverity: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 } },
                ],
              ]
            : [],
        );
      },
    });
    return { service, findingsCalls };
  }

  it('problema do servidor entra uma vez no total, sem marcar um banco (T-148)', async () => {
    const { service } = setup(new MemoryMetricsReader(), true);
    const g = await service.get(ORG_A, '15m');
    expect(g.instances.map((r) => r.findings.open)).toEqual([2, 0]);
    expect(g.totals).toMatchObject({ findingsOpen: 3, findingsBySeverity: { HIGH: 2 } });
  });

  it('todos os bancos da organização, com estado, capacidade e achados; nada da outra', async () => {
    const reader = new MemoryMetricsReader([
      line(ORG_A, INST_A, 'db_up', NOW - 60_000, 1),
      line(ORG_A, INST_A, 'db_connections_total', NOW - 60_000, 30),
      line(ORG_A, INST_A, 'db_connections_usable_max', NOW - 60_000, 120),
      line(ORG_B, INST_B, 'db_up', NOW - 60_000, 0),
    ]);
    const { service, findingsCalls } = setup(reader);
    const g = await service.get(ORG_A, '15m');
    expect(findingsCalls).toEqual([ORG_A]);
    expect(g.instances.map((r) => r.instance.id)).toEqual([INST_A, INST_A2]);
    const a = g.instances[0]!;
    expect(a.health).toBe('up');
    expect(a.stats.connectionUsage.current).toBe(0.25);
    expect(a.findings.open).toBe(2);
    expect(g.instances[1]!.health).toBe('no_data');
    expect(g.instances[1]!.findings.open).toBe(0);
    expect(g.totals).toEqual({
      instances: 2,
      byHealth: { up: 1, down: 0, no_data: 1, unknown: 0 },
      findingsOpen: 2,
      findingsBySeverity: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
    });
    expect(g.metricsAvailable).toBe(true);
    expect(g.generatedAt).toBe(new Date(NOW).toISOString());
    // Cada consulta ao VictoriaMetrics levou o escopo da organização A.
    expect(reader.selectors.length).toBeGreaterThan(0);
    for (const s of reader.selectors) expect(s).toContain(`organization_id="${ORG_A}"`);
  });

  it('VictoriaMetrics fora: bancos como "unknown", achados mantidos, sem 503', async () => {
    const { service } = setup({
      exportRaw: async () => {
        throw new Error('ECONNREFUSED');
      },
      selectors: [],
    } as unknown as MemoryMetricsReader);
    const g = await service.get(ORG_A, '1h');
    expect(g.metricsAvailable).toBe(false);
    expect(g.instances.every((r) => r.health === 'unknown')).toBe(true);
    expect(g.instances[0]!.stats.activeSessions.current).toBeNull();
    expect(g.totals.findingsOpen).toBe(2);
  });

  it('filtros (E10-09): banco e ambiente no servidor, totais batem; opções com todos', async () => {
    const reader = new MemoryMetricsReader([line(ORG_A, INST_A, 'db_up', NOW - 60_000, 1)]);
    const { service } = setup(reader);
    const byEnv = await service.get(ORG_A, '15m', { environment: 'staging' });
    expect(byEnv.instances.map((r) => r.instance.id)).toEqual([INST_A2]);
    expect(byEnv.totals.instances).toBe(1);
    expect(byEnv.totals.findingsOpen).toBe(0);
    expect(byEnv.filters).toEqual({ instanceId: null, environment: 'staging' });
    expect(byEnv.options.map((o) => o.id)).toEqual([INST_A, INST_A2]);

    const byId = await service.get(ORG_A, '15m', { instanceId: INST_A });
    expect(byId.instances.map((r) => r.instance.id)).toEqual([INST_A]);
    expect(byId.totals.findingsOpen).toBe(2);

    // Banco de outra organização no link: não casa com nada da organização A.
    const foreign = await service.get(ORG_A, '15m', { instanceId: INST_B });
    expect(foreign.instances).toEqual([]);
    expect(foreign.options.some((o) => o.id === INST_B)).toBe(false);
    for (const sel of reader.selectors) expect(sel).not.toContain(INST_B);
  });

  it('organização sem bancos: lista vazia', async () => {
    const { service } = setup(new MemoryMetricsReader([]));
    const g = await service.get('0193f6c2-0000-7000-8000-0000000000cc', '15m');
    expect(g.instances).toEqual([]);
    expect(g.totals.instances).toBe(0);
  });
});
