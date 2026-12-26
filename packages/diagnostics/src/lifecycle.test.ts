import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from './__fixtures__/builder';
import { evaluate } from './engine';
import { planLifecycle, type UnresolvedFinding } from './lifecycle';
import { DEFAULT_RULE_SET } from './rules';

const down = input({ series: [series('db_up', [1, ...repeat(0, 9)])] });
const up = input({ series: [series('db_up', repeat(1, 10))] });
const noData = input({ series: [] });

const report = (i: typeof down, end = END) => evaluate({ ...i, windowEnd: end }, DEFAULT_RULE_SET);

const active = (over: Partial<UnresolvedFinding> = {}): UnresolvedFinding => ({
  id: 'f-1',
  dedupKey: 'DB-001:inst-1:instance',
  ruleId: 'DB-001',
  severity: 'CRITICAL',
  status: 'NEW',
  lastSeenAt: END - 5 * MIN,
  ...over,
});

describe('ciclo de vida (E11-11)', () => {
  it('achado sem equivalente aberto → open', () => {
    const actions = planLifecycle([], report(down));
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'open',
        finding: expect.objectContaining({ ruleId: 'DB-001' }),
      }),
    ]);
  });

  it('detectado de novo → touch; NEW vira OPEN; ACKNOWLEDGED e SUPPRESSED ficam', () => {
    expect(planLifecycle([active()], report(down))[0]).toMatchObject({
      type: 'touch',
      id: 'f-1',
      status: 'OPEN',
      escalated: false,
    });
    for (const status of ['ACKNOWLEDGED', 'SUPPRESSED'] as const) {
      expect(planLifecycle([active({ status })], report(down))[0]).toMatchObject({ status });
    }
  });

  it('severidade só sobe: agravamento grava evidência, rebaixamento mantém a maior', () => {
    const lower = planLifecycle([active({ severity: 'HIGH' })], report(down))[0];
    expect(lower).toMatchObject({ severity: 'CRITICAL', escalated: true });
    const same = planLifecycle([active({ severity: 'CRITICAL' })], report(down))[0];
    expect(same).toMatchObject({ severity: 'CRITICAL', escalated: false });
  });

  it('resolve só quando a regra rodou com dados e devolveu ok', () => {
    const actions = planLifecycle([active()], report(up));
    expect(actions).toEqual([
      {
        type: 'resolve',
        id: 'f-1',
        ruleId: 'DB-001',
        ruleVersion: 4,
        reason: 'db_up = 1 em todas as amostras',
        window: { start: END - 4 * 60 * MIN, end: END },
      },
    ]);
  });

  describe('fechamento (T-126)', () => {
    const GIB = 1024 ** 3;
    const size = (database: string, from: number, to: number) =>
      series(
        'db_database_size_bytes',
        Array.from({ length: 13 }, (_, i) => from + ((to - from) * i) / 12),
        { labels: { database }, stepMs: 30 * MIN },
      );
    const growth = (database: string, lastSeenAt: number) =>
      active({
        id: database,
        ruleId: 'DB-005',
        severity: 'LOW',
        dedupKey: `DB-005:inst-1:${database}`,
        lastSeenAt,
      });
    const resolved = (actions: ReturnType<typeof planLifecycle>) =>
      actions.flatMap((a) => (a.type === 'resolve' ? [a.id] : []));

    it('ciclo lento: só fecha depois de 15 min normais (3 coletas)', () => {
      const calm = report(input({ series: [size('erp', 10 * GIB, 10 * GIB)] }));
      expect(resolved(planLifecycle([growth('erp', END - 14 * MIN)], calm))).toEqual([]);
      expect(resolved(planLifecycle([growth('erp', END - 15 * MIN)], calm))).toEqual(['erp']);
    });

    it('intervalo de coleta maior estica o tempo: 3 intervalos', () => {
      const calm = report(
        input({
          series: [size('erp', 10 * GIB, 10 * GIB)],
          expectedCollectors: [
            { collector: 'postgresql.database_size', intervalMs: 20 * MIN, cycle: 'slow' },
          ],
        }),
      );
      expect(resolved(planLifecycle([growth('erp', END - 59 * MIN)], calm))).toEqual([]);
      expect(resolved(planLifecycle([growth('erp', END - 60 * MIN)], calm))).toEqual(['erp']);
    });

    it('cada assunto fecha sozinho; o que não foi medido continua aberto', () => {
      const r = report(
        input({ series: [size('erp', 10 * GIB, 12 * GIB), size('fiscal', GIB, GIB)] }),
      );
      const old = END - 30 * MIN;
      const actions = planLifecycle(
        [growth('erp', old), growth('fiscal', old), growth('sumiu', old)],
        r,
      );
      expect(resolved(actions)).toEqual(['fiscal']);
      expect(actions.find((a) => a.type === 'resolve')).toMatchObject({
        reason: 'fiscal sem crescimento acelerado na janela (0 B)',
      });
      expect(actions.filter((a) => a.type === 'touch').map((a) => a.id)).toEqual(['erp']);
    });

    it('oscilação em curso não segura a queda antiga, mas queda nova ainda curta segura', () => {
      const old = active({ lastSeenAt: END - 5 * MIN });
      const flap = (last: number) =>
        report(input({ series: [series('db_up', [1, 0, 1, 0, 1, last], { stepMs: MIN })] }));
      expect(resolved(planLifecycle([old], flap(1)))).toEqual(['f-1']);
      expect(resolved(planLifecycle([old], flap(0)))).toEqual([]);
    });
  });

  it('sem dados (insufficient_data) nunca resolve', () => {
    expect(planLifecycle([active()], report(noData))).toEqual([]);
  });

  it('não resolve achado de outra regra', () => {
    const other = active({ ruleId: 'DB-002', dedupKey: 'DB-002:inst-1:instance' });
    const actions = planLifecycle([other], report(up));
    expect(actions.filter((a) => a.type === 'resolve')).toEqual([]);
  });

  it('avaliação repetida da mesma janela (retry) não conta de novo nem resolve', () => {
    const seen = active({ lastSeenAt: END });
    expect(planLifecycle([seen], report(down))).toEqual([]);
    expect(planLifecycle([seen], report(up))).toEqual([]);
  });
});
