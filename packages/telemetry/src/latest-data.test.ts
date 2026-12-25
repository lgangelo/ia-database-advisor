import {
  type AgentSummary,
  type CollectorStatus,
  type DatabaseInstance,
  type LatestDataQuery,
  latestDataQuerySchema,
} from '@advisor/contracts';
import { AppError } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import { makeBuckets } from './dashboard';
import {
  buildHistory,
  buildLatestData,
  LatestDataService,
  lastRate,
  latestDataWindowMs,
} from './latest-data';
import type { RawSeries } from './query.service';

const ORG = '11111111-1111-4111-8111-111111111111';
const INSTANCE = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const NOW = Date.parse('2026-12-25T12:00:00Z');
const MIN = 60_000;

const instance: DatabaseInstance = {
  id: INSTANCE,
  agentId: AGENT,
  name: 'erp',
  engine: 'postgresql',
  environment: 'production',
  collectionIntervalSeconds: 60,
  createdAt: '2026-12-01T00:00:00Z',
};

function agent(
  collectors: Partial<CollectorStatus>[] = [],
  status: AgentSummary['status'] = 'online',
): AgentSummary {
  return {
    id: AGENT,
    name: 'srv-01',
    os: 'linux',
    status,
    hostname: 'srv-01',
    arch: 'amd64',
    osVersion: null,
    agentVersion: '1.0.0',
    enrolledAt: '2026-12-01T00:00:00Z',
    lastHeartbeatAt: new Date(NOW - MIN).toISOString(),
    createdAt: '2026-12-01T00:00:00Z',
    revokedAt: null,
    pendingEnrollmentExpiresAt: null,
    heartbeat: {
      uptimeSeconds: 3600,
      bufferBytes: 0,
      bufferOldestAt: null,
      droppedBatches: 0,
      collectors: collectors.map((c) => ({
        id: 'postgresql.instance',
        instanceRef: INSTANCE,
        state: 'ok',
        lastSuccessAt: null,
        lastError: null,
        ...c,
      })),
    },
  };
}

function series(
  metric: RawSeries['metric'],
  collector: string,
  samples: [number, number][],
  labels: Record<string, string> = {},
): RawSeries {
  return {
    metric,
    labels: { instance_id: INSTANCE, engine: 'postgresql', collector, ...labels },
    samples: samples.map(([ago, v]) => ({ t: NOW - ago, v })),
  };
}

const query = (q: Partial<Record<keyof LatestDataQuery, unknown>> = {}) =>
  latestDataQuerySchema.parse({ targetId: INSTANCE, ...q });

function build(raw: RawSeries[], a = agent(), q = query()) {
  return buildLatestData({
    instance,
    agent: a,
    raw,
    now: NOW,
    windowMs: latestDataWindowMs(60),
    intervalSec: 60,
    query: { ...q, limit: 200 },
  });
}

const row = (r: ReturnType<typeof build>, key: string) => r.items.find((i) => i.key === key);

describe('Últimas coletas (E10-11)', () => {
  it('janela curta: 3 × o maior intervalo efetivo, no máximo 3 h', () => {
    expect(latestDataWindowMs(60)).toBe(15 * MIN);
    expect(latestDataWindowMs(600)).toBe(30 * MIN);
    expect(latestDataWindowMs(3600)).toBe(180 * MIN);
  });

  it('em dia, atrasada pelo intervalo efetivo do coletor e sem dado', () => {
    const r = build([
      series('db_active_sessions', 'postgresql.sessions', [[30_000, 3]], { database: 'erp' }),
      // Ciclo rápido de 60 s: 4 min sem amostra passa de 2 intervalos + folga.
      series('db_blocked_sessions', 'postgresql.locks', [[4 * MIN, 0]], { database: 'erp' }),
      // Ciclo lento (5 min): 8 min ainda está em dia.
      series('db_database_size_bytes', 'postgresql.database_size', [[8 * MIN, 1024]], {
        database: 'erp',
      }),
    ]);
    expect(row(r, 'db_active_sessions{database="erp"}')).toMatchObject({
      status: 'fresh',
      value: 3,
      reason: null,
    });
    expect(row(r, 'db_blocked_sessions{database="erp"}')).toMatchObject({
      status: 'late',
      value: 0,
      expectedIntervalMs: MIN,
    });
    expect(row(r, 'db_database_size_bytes{database="erp"}')).toMatchObject({
      status: 'fresh',
      expectedIntervalMs: 5 * MIN,
    });
  });

  it('métrica que nunca chegou aparece com valor null, nunca zero', () => {
    const r = build([]);
    const m = row(r, 'db_deadlocks_total')!;
    expect(m).toMatchObject({
      status: 'missing',
      value: null,
      ratePerSecond: null,
      lastSampleAt: null,
    });
    expect(r.items.every((i) => i.status !== 'missing' || i.value === null)).toBe(true);
    // db_collector_up é o estado dos coletores, mostrado à parte.
    expect(r.items.some((i) => i.metric === 'db_collector_up')).toBe(false);
  });

  it('contador: variação por segundo com o bruto disponível; reinício conta o valor novo', () => {
    const r = build([
      series(
        'db_transactions_total',
        'postgresql.stat_database',
        [
          [2 * MIN, 1000],
          [MIN, 1600],
        ],
        { database: 'erp' },
      ),
    ]);
    expect(row(r, 'db_transactions_total{database="erp"}')).toMatchObject({
      value: 1600,
      ratePerSecond: 10,
    });
    expect(
      lastRate([
        { t: 0, v: 500 },
        { t: 10_000, v: 20 },
      ]),
    ).toBe(2);
    expect(lastRate([{ t: 0, v: 1 }])).toBeNull();
  });

  it('motivos: engine, agente, extensão, erro do coletor, sem série e desconhecido', () => {
    const r = build(
      [
        series('db_up', 'postgresql.instance', [[30_000, 1]]),
        series('db_collector_up', 'postgresql.table_stats', [
          [MIN, 1],
          [2 * MIN, 1],
        ]),
      ],
      agent([
        { id: 'postgresql.instance', state: 'ok' },
        { id: 'postgresql.statements', state: 'disabled' },
        {
          id: 'postgresql.locks',
          state: 'error',
          lastError: { code: 'PERMISSION_DENIED', message: 'permissão negada (SQLSTATE 42501)' },
        },
        { id: 'postgresql.table_stats', state: 'ok' },
      ]),
    );
    expect(row(r, 'db_tablespace_used_ratio')!.reason!.code).toBe('not_in_engine');
    expect(row(r, 'db_cpu_usage_ratio')!.reason!.code).toBe('not_collected_by_agent');
    expect(row(r, 'db_query_duration_ms')!.reason!.code).toBe('extension_missing');
    expect(row(r, 'db_blocked_sessions')!.reason).toMatchObject({
      code: 'collector_error',
      detail: { code: 'PERMISSION_DENIED' },
    });
    expect(row(r, 'db_table_live_rows')!.reason!.code).toBe('no_series');
    // Coletor sem heartbeat nem execuções na janela: não se sabe.
    expect(row(r, 'db_wait_duration_ms')!.reason!.code).toBe('unknown');
  });

  it('recurso opcional desligado: com o código novo do agente e deduzido na 0.1.0', () => {
    const withCode = build(
      [],
      agent([
        {
          id: 'postgresql.statements',
          state: 'disabled',
          lastError: { code: 'EXTENSION_MISSING', message: 'sem pg_stat_statements' },
        },
      ]),
    );
    expect(row(withCode, 'db_query_duration_ms')!.reason).toMatchObject({
      code: 'extension_missing',
      detail: { code: 'EXTENSION_MISSING' },
    });
    const sql = buildLatestData({
      instance: { ...instance, engine: 'sqlserver' },
      agent: agent([
        { id: 'sqlserver.query_store', state: 'disabled' },
        {
          id: 'sqlserver.query_stats',
          state: 'disabled',
          lastError: { code: 'UNSUPPORTED', message: 'versão' },
        },
      ]),
      raw: [],
      now: NOW,
      windowMs: latestDataWindowMs(60),
      intervalSec: 60,
      query: { ...query(), limit: 200 },
    });
    expect(row(sql, 'db_query_duration_ms')!.reason!.code).toBe('query_store_off');
    expect(row(sql, 'db_statement_executions')!.reason).toMatchObject({
      code: 'collector_disabled',
      detail: { code: 'UNSUPPORTED' },
    });
  });

  it('banco inacessível e agente parado explicam a falta antes do coletor', () => {
    const down = build(
      [series('db_up', 'postgresql.instance', [[30_000, 0]])],
      agent([
        {
          id: 'postgresql.instance',
          state: 'error',
          lastError: { code: 'AUTH_FAILED', message: 'login recusado' },
        },
      ]),
    );
    expect(row(down, 'db_active_sessions')!.reason).toMatchObject({
      code: 'database_unreachable',
      detail: { code: 'AUTH_FAILED' },
    });
    const offline = build([], agent([], 'offline'));
    expect(row(offline, 'db_active_sessions')!.reason!.code).toBe('agent_offline');
  });

  it('estado dos coletores: heartbeat + execuções e falhas na janela', () => {
    const r = build(
      [
        series('db_collector_up', 'postgresql.locks', [
          [3 * MIN, 1],
          [2 * MIN, 0],
          [MIN, 0],
        ]),
      ],
      agent([
        {
          id: 'postgresql.locks',
          state: 'error',
          lastError: { code: 'TIMEOUT', message: 'tempo esgotado' },
        },
      ]),
    );
    const c = r.collectors.find((x) => x.id === 'postgresql.locks')!;
    expect(c).toMatchObject({
      state: 'error',
      runsInWindow: 3,
      failuresInWindow: 2,
      lastRunAt: new Date(NOW - MIN).toISOString(),
      lastError: { code: 'TIMEOUT' },
      cycle: 'fast',
      intervalMs: MIN,
    });
    // Coletor esperado na engine, sem heartbeat: aparece como desconhecido, nunca como ok.
    expect(r.collectors.find((x) => x.id === 'postgresql.waits')!.state).toBe('unknown');
  });

  it('filtros: coletor, situação, texto nos rótulos e nomes legíveis; contagem antes da situação', () => {
    const raw = [
      series('db_table_live_rows', 'postgresql.table_stats', [[MIN, 10]], {
        database: 'erp',
        table: 'public.pedidos',
      }),
      series('db_table_live_rows', 'postgresql.table_stats', [[MIN, 20]], {
        database: 'erp',
        table: 'public.clientes',
      }),
    ];
    const byText = build(raw, agent(), query({ q: 'pedidos' }));
    expect(byText.items.map((i) => i.labels.table)).toEqual(['public.pedidos']);
    const byCollector = build(raw, agent(), query({ collector: 'postgresql.table_stats' }));
    expect(byCollector.items.every((i) => i.collector === 'postgresql.table_stats')).toBe(true);
    expect(byCollector.counts.fresh).toBe(2);
    const onlyMissing = build(
      raw,
      agent(),
      query({ collector: 'postgresql.table_stats', status: 'missing' }),
    );
    expect(onlyMissing.counts).toEqual(byCollector.counts);
    expect(onlyMissing.items.every((i) => i.status === 'missing')).toBe(true);
    const byName = build(raw, agent(), query({ metrics: 'db_deadlocks_total' }));
    expect(byName.items.map((i) => i.metric)).toEqual(['db_deadlocks_total']);
  });

  it('paginação por offset e limite', () => {
    const all = build([]);
    const page = buildLatestData({
      instance,
      agent: agent(),
      raw: [],
      now: NOW,
      windowMs: latestDataWindowMs(60),
      intervalSec: 60,
      query: query({ limit: 5, offset: 5 }),
    });
    expect(page.total).toBe(all.total);
    expect(page.items.map((i) => i.key)).toEqual(all.items.slice(5, 10).map((i) => i.key));
  });

  it('histórico: gauge pelo valor; contador por segundo e acumulado; só a série pedida', () => {
    const b = makeBuckets(NOW, 15 * MIN);
    const raw = [
      series(
        'db_transactions_total',
        'postgresql.stat_database',
        [
          [3 * MIN, 0],
          [2 * MIN, 600],
          [MIN, 1200],
        ],
        { database: 'erp' },
      ),
      series('db_transactions_total', 'postgresql.stat_database', [[MIN, 99]], {
        database: 'outro',
      }),
    ];
    const h = buildHistory(
      {
        targetType: 'instance',
        targetId: INSTANCE,
        metric: 'db_transactions_total',
        labels: { database: 'erp' },
        range: '15m',
      },
      raw,
      b,
    );
    const rates = h.series.points.map((p) => p[1]).filter((v) => v !== null);
    expect(rates).toEqual([10, 10]);
    expect(h.raw!.points.map((p) => p[1]).filter((v) => v !== null)).toEqual([0, 600, 1200]);
    const g = buildHistory(
      {
        targetType: 'instance',
        targetId: INSTANCE,
        metric: 'db_active_sessions',
        labels: {},
        range: '15m',
      },
      [series('db_active_sessions', 'postgresql.sessions', [[MIN, 4]])],
      b,
    );
    expect(g.raw).toBeNull();
    expect(g.series.points.filter((p) => p[1] !== null)).toHaveLength(1);
  });
});

describe('LatestDataService', () => {
  const clock = { now: () => new Date(NOW) };

  it('banco de outra organização: 404 antes de ler métricas', async () => {
    let reads = 0;
    const svc = new LatestDataService({
      instances: {
        get: async () => {
          throw new AppError('not_found', 'NOT_FOUND', 'Banco não encontrado.');
        },
      },
      agents: { get: async () => agent() },
      metrics: { rawSeries: async () => ((reads += 1), []) },
      clock,
    });
    await expect(svc.list(ORG, query())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reads).toBe(0);
  });

  it('lê só as métricas da engine, na janela curta; VictoriaMetrics fora → 503', async () => {
    const calls: { metrics: readonly string[]; startMs: number; endMs: number }[] = [];
    const svc = new LatestDataService({
      instances: { get: async () => instance },
      agents: { get: async () => agent() },
      metrics: {
        rawSeries: async (_scope, q) => {
          calls.push(q);
          return [];
        },
      },
      clock,
    });
    await svc.list(ORG, query());
    expect(calls[0]!.endMs - calls[0]!.startMs).toBe(15 * MIN);
    expect(calls[0]!.metrics).not.toContain('db_tablespace_used_ratio');

    const down = new LatestDataService({
      instances: { get: async () => instance },
      agents: { get: async () => agent() },
      metrics: {
        rawSeries: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
      clock,
    });
    await expect(down.list(ORG, query())).rejects.toMatchObject({ code: 'METRICS_UNAVAILABLE' });
  });
});
