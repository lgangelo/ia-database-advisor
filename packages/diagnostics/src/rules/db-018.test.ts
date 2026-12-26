import { describe, expect, it } from 'vitest';
import { input, MIN, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db018 } from './db-018';

const H = 60 * MIN;
const DAY = 24 * H;
const SET = { version: 1, rules: [db018] };
const oracle = { instanceId: 'inst-1', engine: 'oracle' as const, capabilities: [] };
const STEP = { stepMs: 5 * MIN };

const routine = (
  name: string,
  o: { state?: number; ok?: number[]; delay?: number; every?: number; failures?: number } = {},
) => {
  const labels = { labels: { database: 'ERP', routine: name }, ...STEP };
  const flat = (v: number) => [v, v, v];
  return [
    series('db_routine_state', flat(o.state ?? 1), labels),
    series('db_routine_last_run_ok', o.ok ?? flat(1), labels),
    series('db_routine_delay_ms', flat(o.delay ?? 0), labels),
    series('db_routine_interval_ms', flat(o.every ?? DAY), labels),
    series('db_routine_failures', flat(o.failures ?? 0), labels),
    series('db_routine_last_run_age_ms', flat(H), labels),
  ];
};
const run = (...list: ReturnType<typeof routine>[]) =>
  evaluate(
    input({
      instance: oracle,
      series: [
        series('db_routine_count', [list.length, list.length, list.length], {
          labels: { database: 'ERP' },
          ...STEP,
        }),
        ...list.flat(),
      ],
    }),
    SET,
  ).results[0]!;

describe('DB-018 — rotina com falha ou atrasada', () => {
  it('sem coleta não conclui; sem nenhuma rotina está ok', () => {
    expect(evaluate(input({ instance: oracle, series: [] }), SET).results[0]!.status).toBe(
      'insufficient_data',
    );
    expect(run().status).toBe('ok');
  });

  it('falha na última execução → MEDIUM, com as falhas do dia', () => {
    const f = run(routine('CARGA', { ok: [1, 1, 0], failures: 3 })).findings[0]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dedupKey: 'DB-018:inst-1:ERP:CARGA' });
    expect(f.summary).toBe(
      'A rotina CARGA, do banco ERP, falhou na última execução, e 3 vezes nas últimas 24 h.',
    );
    expect(f.evidence[0]?.values).toMatchObject({ failures24h: 3, lastRunOk: false });
  });

  it('rotina frequente: a falha precisa aparecer em duas coletas', () => {
    expect(run(routine('A', { ok: [1, 1, 0], every: 5 * MIN })).status).toBe('insufficient_data');
    expect(run(routine('A', { ok: [1, 0, 0], every: 5 * MIN })).findings).toHaveLength(1);
  });

  it('atraso proporcional ao ritmo; um dia parado → HIGH', () => {
    expect(run(routine('A', { delay: 90 * MIN })).status).toBe('ok');
    expect(run(routine('A', { delay: 2 * H })).findings[0]).toMatchObject({
      severity: 'MEDIUM',
      summary: 'A rotina A, do banco ERP, devia ter rodado há 2 h e ainda não começou.',
    });
    expect(run(routine('A', { delay: 15 * MIN, every: 10 * MIN })).findings).toHaveLength(1);
    expect(run(routine('A', { delay: DAY })).findings[0]?.severity).toBe('HIGH');
  });

  it('parada pelo próprio banco → HIGH', () => {
    expect(run(routine('A', { state: 3, ok: [0, 0, 0] })).findings[0]).toMatchObject({
      severity: 'HIGH',
    });
  });

  it('desativada é neutra e as normais saem em `cleared`', () => {
    expect(run(routine('A', { state: 0, ok: [0, 0, 0] })).status).toBe('ok');
    const r = run(routine('A', { ok: [0, 0, 0] }), routine('B'), routine('C', { state: 0 }));
    expect(r.findings.map((f) => f.subject)).toEqual(['ERP:A']);
    expect(r).toMatchObject({ cleared: [{ subject: 'ERP:B' }, { subject: 'ERP:C' }] });
  });
});
