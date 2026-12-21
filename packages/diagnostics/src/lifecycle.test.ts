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
        ruleVersion: 1,
        reason: 'db_up = 1 em todas as amostras',
        window: { start: END - 15 * MIN, end: END },
      },
    ]);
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
