import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { planLifecycle } from '../lifecycle';
import { db016 } from './db-016';

const SET = { version: 1, rules: [db016] };
const states = (database: string, v: (number | null)[], end = END) =>
  series('db_database_state', v, { labels: { database }, stepMs: MIN, end });
const run = (list: ReturnType<typeof states>[], open: string[] = []) =>
  evaluate(input({ series: list }), SET, {
    openFindings: open.map((subject) => ({ ruleId: 'DB-016', subject })),
  });
const one = (...v: (number | null)[]) =>
  run([states('ERP', v), states('master', repeat(0, 3))]).results[0]!;

describe('DB-016 — banco fora do ar dentro da instância', () => {
  it('SUSPECT, RECOVERY_PENDING e EMERGENCY → HIGH em duas coletas', () => {
    for (const [code, name] of [
      [4, 'SUSPECT'],
      [3, 'RECOVERY_PENDING'],
      [5, 'EMERGENCY'],
    ] as const) {
      const f = one(0, code, code).findings[0]!;
      expect(f).toMatchObject({ severity: 'HIGH', dedupKey: 'DB-016:inst-1:ERP' });
      expect(f.summary).toContain(`O banco ERP está em ${name}: `);
      expect(f.evidence[0]?.values).toMatchObject({ state: name, samples: 2 });
    }
    // Troca entre estados graves não zera a contagem.
    expect(one(0, 3, 4).findings[0]?.summary).toContain('SUSPECT');
  });

  it('uma coleta só não abre, e também não vira "tudo certo"', () => {
    expect(one(0, 0, 4).status).toBe('insufficient_data');
  });

  it('RECOVERING só depois de 15 min', () => {
    expect(one(...repeat(2, 15)).status).toBe('insufficient_data');
    expect(one(...repeat(2, 16)).findings[0]?.severity).toBe('MEDIUM');
  });

  it('RESTORING só depois de 1 h, em LOW, dizendo que pode ser réplica', () => {
    expect(one(...repeat(1, 60)).status).toBe('insufficient_data');
    const f = one(...repeat(1, 61)).findings[0]!;
    expect(f.severity).toBe('LOW');
    expect(f.summary).toContain('log shipping');
  });

  it('coleta de 1 h em 1 h ainda mede a persistência', () => {
    const o = { labels: { database: 'ERP' }, stepMs: 60 * MIN };
    const r = evaluate(
      input({
        series: [series('db_database_state', [1, 1, 1], o)],
        expectedCollectors: [
          { collector: 'sqlserver.instance', intervalMs: 60 * MIN, cycle: 'fast' },
        ],
      }),
      SET,
    );
    expect(r.findings).toHaveLength(1);
  });

  it('OFFLINE de propósito não alarma', () => {
    expect(one(...repeat(6, 120)).status).toBe('ok');
  });

  it('um achado por banco; o normal sai em `cleared`', () => {
    const r = run([states('A', [4, 4]), states('B', [0, 0])]).results[0]!;
    expect(r.findings.map((f) => f.subject)).toEqual(['A']);
    expect(r).toMatchObject({ cleared: [{ subject: 'B' }] });
  });

  it('aberto, segue durante o conserto e só fecha com o banco de volta', () => {
    const other = states('B', repeat(0, 3));
    expect(run([states('A', [4, 4, 1]), other], ['A']).results[0]!.status).toBe('triggered');
    expect(run([states('A', [4, 1, 0]), other], ['A']).results[0]!.status).toBe('ok');
  });

  it('banco que saiu da lista fecha pela ausência; uma coleta sem ele não basta', () => {
    const gone = (missing: number) =>
      run([states('A', repeat(4, 3), END - missing * MIN), states('B', repeat(0, 10))], ['A']);
    expect(gone(1).results[0]!.status).toBe('insufficient_data');
    const report = gone(2);
    expect(report.results[0]!.status).toBe('ok');
    const open = {
      id: 'f1',
      dedupKey: 'DB-016:inst-1:A',
      ruleId: 'DB-016',
      severity: 'HIGH',
      status: 'OPEN',
    } as const;
    expect(planLifecycle([{ ...open, lastSeenAt: END - 5 * MIN }], report)[0]?.type).toBe(
      'resolve',
    );
    // Antes de 5 min desde a última detecção, espera.
    expect(planLifecycle([{ ...open, lastSeenAt: END - 2 * MIN }], report)).toEqual([]);
  });

  it('sem coleta ou coleta velha não conclui nada; outra engine não se aplica', () => {
    expect(run([]).results[0]!.status).toBe('insufficient_data');
    expect(run([states('A', [4, 4], END - 60 * MIN)], ['A']).results[0]!.status).toBe(
      'insufficient_data',
    );
    const pg = { instanceId: 'inst-1', engine: 'postgresql' as const, capabilities: [] };
    expect(evaluate(input({ instance: pg, series: [] }), SET).results[0]!.status).toBe(
      'not_applicable',
    );
  });
});
