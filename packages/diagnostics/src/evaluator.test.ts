import { createLogger } from '@advisor/core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { RawSeries } from '@advisor/telemetry';
import { BASELINE_SETTINGS } from './baseline';
import {
  agentBacklogFrom,
  DiagnosticsEvaluator,
  expectedCollectorsFor,
  MemoryBaselineCache,
} from './evaluator';
import { DEFAULT_RULE_SET } from './rules';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const INST = '0193f6a0-1111-7222-8333-000000000001';
const AGENT = '0193f6c2-0000-7000-8000-0000000000a1';
const noHost = { hostRawSeries: async () => [], hostSampledSeries: async () => [] };

/** Pool falso: responde pelo texto da consulta e registra tudo o que foi executado. */
function fakePool(readStatus: string, writeStatus: string, speaks = true) {
  const sql: string[] = [];
  const client = {
    query: async (text: string) => {
      sql.push(text);
      if (text.includes('AS org_status')) {
        return {
          rows: [
            {
              org_status: readStatus,
              agent_id: AGENT,
              agent_name: 'srv-01',
              speaks_for_server: speaks,
              engine: 'postgresql',
              collection_interval_seconds: 60,
              instance_created_at: new Date(0),
              last_heartbeat_at: null,
              last_heartbeat: null,
            },
          ],
        };
      }
      if (text.includes('FOR SHARE')) return { rows: [{ status: writeStatus }] };
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sql };
}

type Reader = (q: { metrics: readonly string[]; startMs: number; endMs: number }) => RawSeries[];

function evaluator(pool: pg.Pool, read: Reader = () => []) {
  let metricsCalls = 0;
  const ranges: { startMs: number; endMs: number }[] = [];
  const ev = new DiagnosticsEvaluator({
    pool,
    metrics: {
      ...noHost,
      rawSeries: async (_scope, q) => {
        metricsCalls++;
        ranges.push({ startMs: q.startMs, endMs: q.endMs });
        return read(q);
      },
    },
    ruleSet: DEFAULT_RULE_SET,
    logger: createLogger({ name: 'teste', level: 'silent' }),
  });
  return { ev, metricsCalls: () => metricsCalls, ranges };
}

describe('avaliação e organização encerrada', () => {
  it('org já encerrada na leitura: pula, sem consultar métricas nem gravar', async () => {
    const { pool, sql } = fakePool('closed', 'closed');
    const { ev, metricsCalls } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toEqual({
      status: 'skipped',
      reason: 'organização closed',
    });
    expect(metricsCalls()).toBe(0);
    expect(sql.some((q) => /INSERT INTO findings/.test(q))).toBe(false);
  });

  it('org encerrada entre a leitura e a gravação: a rechecagem na transação impede gravar', async () => {
    const { pool, sql } = fakePool('active', 'closed');
    const { ev, metricsCalls } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toMatchObject({
      status: 'skipped',
    });
    // Uma leitura por janela distinta entre as regras (15 min, 1 h, 6 h…) e, para a linha de
    // base, uma por janela comparável em cada duração usada (1 h: DB-006/007; 6 h: DB-005).
    const comparable = BASELINE_SETTINGS.weeks + BASELINE_SETTINGS.days;
    expect(metricsCalls()).toBe(ev.metricLookbacks().size + 2 * comparable);
    expect(sql.some((q) => /pg_advisory_xact_lock|INSERT INTO findings/.test(q))).toBe(false);
  });

  it('a leitura do banco filtra pela organização explicitamente, além do RLS', async () => {
    const { pool, sql } = fakePool('active', 'active');
    const { ev } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toMatchObject({
      status: 'evaluated',
    });
    expect(sql.find((q) => q.includes('AS org_status'))).toMatch(/d\.organization_id = \$2/);
  });

  it('lê cada métrica pela maior janela entre as regras que a usam', () => {
    const { ev } = evaluator(fakePool('active', 'active').pool);
    const groups = ev.metricLookbacks();
    // 6 h só para o que as regras longas usam (tamanho na DB-005, consultas na DB-007).
    expect(groups.get(6 * 60 * 60_000)).toEqual(
      expect.arrayContaining(['db_database_size_bytes', 'db_statement_duration_ms']),
    );
    expect(groups.get(6 * 60 * 60_000)).not.toContain('db_up');
    // Cada métrica aparece em um grupo só.
    const all = [...groups.values()].flat();
    expect(new Set(all).size).toBe(all.length);
    expect(groups.get(4 * 60 * 60_000)).toContain('db_up');
  });
});

describe('linha de base histórica no avaliador', () => {
  const HOUR = 60 * 60_000;
  const T = Date.UTC(2026, 11, 21, 14, 10);
  const historic = (q: { endMs: number }) => q.endMs < T - 12 * HOUR;
  /** Histórico de waits: 3 tarefas esperando o tempo todo, em qualquer janela pedida. */
  const waits: Reader = (q) => {
    if (!historic(q) || !q.metrics.includes('db_wait_duration_ms')) return [];
    const samples = [];
    for (let t = q.startMs, acc = 0; t <= q.endMs; t += 60_000, acc += 3 * 60_000) {
      samples.push({ t, v: acc });
    }
    return [{ metric: 'db_wait_duration_ms', labels: { wait_class: 'lock' }, samples }];
  };

  it('calcula pela mediana das semanas e lê o histórico uma vez por hora', async () => {
    const { ev, ranges } = evaluator(fakePool('active', 'active').pool, waits);
    const b = await ev.baselines(ORG, INST, 'postgresql', T, []);
    expect(b['DB-006']?.subjects.instance).toEqual({ value: 3, kind: 'weekly', windows: 4 });
    expect(b['DB-006']).toMatchObject({
      weeklyWindows: 4,
      dailyWindows: 6,
      slotEnd: T - 10 * 60_000 + HOUR,
    });
    const reads = ranges.length;
    // Mesma hora: tudo do cache.
    await ev.baselines(ORG, INST, 'postgresql', T + 40 * 60_000, []);
    expect(ranges.length).toBe(reads);
    // Hora seguinte: relê.
    await ev.baselines(ORG, INST, 'postgresql', T + HOUR, []);
    expect(ranges.length).toBe(2 * reads);
    // Oracle (outra hora): as três regras com baseline se aplicam (T-107), duas durações lidas.
    const before = ranges.length;
    expect(Object.keys(await ev.baselines(ORG, INST, 'oracle', T + 2 * HOUR, [])).sort()).toEqual([
      'DB-005',
      'DB-006',
      'DB-007',
    ]);
    expect(ranges.length).toBe(before + 2 * (BASELINE_SETTINGS.weeks + BASELINE_SETTINGS.days));
  });

  it('falha ao ler o histórico: regra recebe o erro, avaliação segue e a hora não fica cacheada', async () => {
    const { pool } = fakePool('active', 'active');
    let fail = true;
    const ev = new DiagnosticsEvaluator({
      pool,
      metrics: {
        ...noHost,
        rawSeries: async (_s, q) => {
          if (fail && q.endMs < T - 12 * HOUR) throw new Error('VictoriaMetrics fora');
          return [];
        },
      },
      ruleSet: DEFAULT_RULE_SET,
      logger: createLogger({ name: 'teste', level: 'silent' }),
    });
    const b = await ev.baselines(ORG, INST, 'postgresql', T, []);
    expect(b['DB-006']).toMatchObject({
      error: 'falha ao ler o histórico de métricas',
      subjects: {},
    });
    await expect(ev.evaluateInstance(ORG, INST, T)).resolves.toMatchObject({ status: 'evaluated' });
    fail = false;
    const again = await ev.baselines(ORG, INST, 'postgresql', T, []);
    expect(again['DB-006']?.error).toBeUndefined();
  });

  it('cache em memória guarda só a hora atual e a anterior', () => {
    const cache = new MemoryBaselineCache(3);
    const b = (slotEnd: number) => ({ slotEnd, subjects: {}, weeklyWindows: 0, dailyWindows: 0 });
    cache.set('a', b(HOUR));
    cache.set('b', b(2 * HOUR));
    cache.set('c', b(3 * HOUR));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeDefined();
    cache.set('d', b(3 * HOUR));
    cache.set('e', b(3 * HOUR));
    expect(cache.size).toBe(3);
  });
});

describe('métricas do servidor (T-148)', () => {
  const T = Date.UTC(2026, 11, 26, 12, 20);
  const MIN = 60_000;
  /** Disco de 100 GB com 1 GB livre, medido a cada minuto. */
  function setup(speaks: boolean, fail = false) {
    const { pool, sql } = fakePool('active', 'active', speaks);
    const calls: { kind: string; scope: unknown; metrics: readonly string[] }[] = [];
    const ev = new DiagnosticsEvaluator({
      pool,
      metrics: {
        rawSeries: async () => [],
        hostRawSeries: async (scope, q) => {
          calls.push({ kind: 'raw', scope, metrics: q.metrics });
          if (fail) throw new Error('VictoriaMetrics fora');
          const at = (v: number) =>
            Array.from({ length: 60 }, (_, i) => ({ t: q.endMs - (59 - i) * MIN, v }));
          const labels = { mount: '/dados' };
          return [
            { metric: 'host_filesystem_available_bytes', labels, samples: at(1024 ** 3) },
            { metric: 'host_filesystem_size_bytes', labels, samples: at(100 * 1024 ** 3) },
          ];
        },
        hostSampledSeries: async (scope, q) => {
          calls.push({ kind: 'hora', scope, metrics: q.metrics });
          return [];
        },
      },
      ruleSet: DEFAULT_RULE_SET,
      logger: createLogger({ name: 'teste', level: 'silent' }),
    });
    return { ev, calls, sql };
  }

  it('o banco que responde pelo servidor lê no escopo do agente e abre o problema', async () => {
    const { ev, calls } = setup(true);
    await expect(ev.evaluateInstance(ORG, INST, T)).resolves.toMatchObject({ findings: 1 });
    expect(calls.map((c) => c.kind)).toEqual(['raw', 'hora']);
    expect(
      calls.every(
        (c) => JSON.stringify(c.scope) === JSON.stringify({ orgId: ORG, agentId: AGENT }),
      ),
    ).toBe(true);
    // O histórico por hora só é relido na hora seguinte.
    await ev.evaluateInstance(ORG, INST, T + MIN);
    expect(calls.filter((c) => c.kind === 'hora')).toHaveLength(1);
    await ev.evaluateInstance(ORG, INST, T + 60 * MIN);
    expect(calls.filter((c) => c.kind === 'hora')).toHaveLength(2);
  });

  it('os outros bancos do mesmo servidor não leem nem repetem o problema', async () => {
    const { ev, calls, sql } = setup(false);
    await expect(ev.evaluateInstance(ORG, INST, T)).resolves.toMatchObject({ findings: 0 });
    expect(calls).toEqual([]);
    const q = sql.find((s) => s.includes('speaks_for_server'))!;
    expect(q).toMatch(/s\.organization_id = d\.organization_id/);
    expect(q).toMatch(/s\.deleted_at IS NULL/);
  });

  it('falha ao ler o servidor não derruba a avaliação do banco', async () => {
    const { ev } = setup(true, true);
    await expect(ev.evaluateInstance(ORG, INST, T)).resolves.toMatchObject({ status: 'evaluated' });
  });
});

describe('coletores esperados e buffer do agente (T-110)', () => {
  const HB_AT = new Date(Date.UTC(2026, 11, 24, 10, 0));
  const row = {
    collection_interval_seconds: 60,
    instance_created_at: new Date(Date.UTC(2026, 11, 1)),
    last_heartbeat_at: HB_AT,
    last_heartbeat: {
      uptimeSeconds: 120,
      buffer: { oldestAt: '2026-12-24T09:40:00.000Z' },
      collectors: [
        { id: 'postgresql.sessions', instanceRef: INST, state: 'ok' },
        { id: 'postgresql.database_size', instanceRef: INST, state: 'starting' },
        { id: 'postgresql.table_stats', instanceRef: INST, state: 'disabled' },
        { id: 'postgresql.sessions', instanceRef: 'outra', state: 'ok' },
      ],
    },
  };

  it('intervalo efetivo por ciclo e carência desde o início do agente', () => {
    const since = HB_AT.getTime() - 120_000;
    expect(expectedCollectorsFor(row, INST)).toEqual([
      { collector: 'postgresql.sessions', intervalMs: 60_000, cycle: 'fast', since },
      { collector: 'postgresql.database_size', intervalMs: 300_000, cycle: 'slow', since },
    ]);
    // Sem heartbeat com uptime: a carência é o cadastro do banco.
    expect(
      expectedCollectorsFor(
        { ...row, last_heartbeat: { collectors: row.last_heartbeat.collectors } },
        INST,
      )[0]?.since,
    ).toBe(Date.UTC(2026, 11, 1));
  });

  it('buffer só conta com heartbeat recente', () => {
    expect(agentBacklogFrom(row, HB_AT.getTime() + 60_000)).toBe(Date.UTC(2026, 11, 24, 9, 40));
    expect(agentBacklogFrom(row, HB_AT.getTime() + 11 * 60_000)).toBeNull();
    expect(
      agentBacklogFrom(
        { ...row, last_heartbeat: { ...row.last_heartbeat, buffer: { oldestAt: null } } },
        HB_AT.getTime(),
      ),
    ).toBeNull();
  });
});
