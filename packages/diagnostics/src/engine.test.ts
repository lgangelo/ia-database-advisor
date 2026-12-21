import { describe, expect, it } from 'vitest';
import { END, MIN, input, series } from './__fixtures__/builder';
import {
  RuleConfigError,
  RuleRegistry,
  defineRule,
  evaluate,
  renderTemplate,
  resolveParams,
  type RuleSet,
} from './engine';
import { DEFAULT_RULE_SET, db010 } from './rules';
import { combineByTime, formatDuration, formatPercent, longestRun, runs, sum } from './series';

const probe = defineRule({
  id: 'DB-003',
  version: 1,
  title: 'Regra de teste',
  dimension: 'concorrencia',
  engines: ['postgresql'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_deadlocks_total'],
  params: {
    windowMs: { value: 5 * MIN, unit: 'ms', provisional: true, description: 'janela' },
    limit: { value: 1, unit: 'count', provisional: true, description: 'limite' },
  },
  defaultSeverity: 'LOW',
  severityProvisional: true,
  findingTemplate: 'Viu {n} pontos.',
  recommendationTemplate: 'Nada a fazer ({n}).',
  evaluate(ctx) {
    const points = ctx.series('db_deadlocks_total').flatMap((s) => s.points);
    if (points.length < ctx.params.limit) return { status: 'ok', reason: 'poucos pontos' };
    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: 'LOW',
          vars: { n: points.length },
          evidence: [{ kind: 'series', description: 'pontos', points }],
        },
      ],
    };
  },
});

const set = (...rules: RuleSet['rules']): RuleSet => ({ version: 7, rules });
const pg = { instanceId: 'pg-1', engine: 'postgresql' as const, capabilities: [] };

describe('engine', () => {
  it('corta as séries na janela da regra e monta o finding com ref, dedupKey e params', () => {
    const report = evaluate(
      input({
        instance: pg,
        // 10 pontos de 1 em 1 min; a janela de 5 min pega os 6 últimos (inclui as bordas).
        series: [series('db_deadlocks_total', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { stepMs: MIN })],
      }),
      set(probe),
    );
    expect(report.ruleSetVersion).toBe(7);
    const f = report.findings[0]!;
    expect(f.summary).toBe('Viu 6 pontos.');
    expect(f.recommendation).toBe('Nada a fazer (6).');
    expect(f.dedupKey).toBe('DB-003:pg-1:instance');
    expect(f.window).toEqual({ start: END - 5 * MIN, end: END });
    expect(f.evidence[0]?.ref).toBe('E1');
    expect(f.params.limit).toEqual({ value: 1, provisional: true });
  });

  it('parâmetro trocado por chamada deixa de ser marcado como provisório', () => {
    const report = evaluate(
      input({ instance: pg, series: [series('db_deadlocks_total', [1, 2, 3])] }),
      set(probe),
      { params: { 'DB-003': { limit: 2 } } },
    );
    expect(report.findings[0]?.params.limit).toEqual({ value: 2, provisional: false });
    expect(report.findings[0]?.params.windowMs?.provisional).toBe(true);
  });

  it('regra de outra engine ou sem capability fica not_applicable', () => {
    const r1 = evaluate(input({ series: [] }), set(probe));
    expect(r1.results[0]).toMatchObject({ status: 'not_applicable', findings: [] });
    const needsCap = { ...probe, requiredCapabilities: ['pg_stat_statements'] };
    const r2 = evaluate(input({ instance: pg, series: [] }), set(needsCap));
    expect(r2.results[0]).toMatchObject({
      status: 'not_applicable',
      reason: 'capabilities ausentes: pg_stat_statements',
    });
  });

  it('é determinístico: mesma entrada, mesma saída', () => {
    const i = input({ instance: pg, series: [series('db_deadlocks_total', [3, 1, 2])] });
    expect(evaluate(i, set(probe))).toEqual(evaluate(i, set(probe)));
  });

  it('rejeita entrada fora do contrato (métrica desconhecida)', () => {
    expect(() =>
      evaluate(
        input({ series: [{ metric: 'db_x' as never, labels: {}, samples: [] }] }),
        DEFAULT_RULE_SET,
      ),
    ).toThrow();
  });

  it('corta evidências longas mantendo início e fim', () => {
    const many = Array.from({ length: 300 }, (_, i) => i);
    const report = evaluate(
      input({ instance: pg, series: [series('db_deadlocks_total', many, { stepMs: 1000 })] }),
      set(probe),
    );
    const ev = report.findings[0]!.evidence[0]!;
    expect(ev.points).toHaveLength(120);
    expect(ev.truncated).toBe(true);
    expect(ev.points?.[119]?.t).toBe(END);
  });
});

describe('parâmetros e templates', () => {
  it('recusa parâmetro desconhecido, negativo ou janela zero', () => {
    expect(() => resolveParams(db010, { x: 1 })).toThrow(RuleConfigError);
    expect(() => resolveParams(db010, { missedIntervals: -1 })).toThrow(RuleConfigError);
    expect(() => resolveParams(db010, { windowMs: 0 })).toThrow(RuleConfigError);
  });

  it('template com placeholder sem valor é erro', () => {
    expect(renderTemplate('a {b}', { b: 1 })).toBe('a 1');
    expect(() => renderTemplate('a {c}', {})).toThrow(RuleConfigError);
  });
});

describe('registro de regras versionadas', () => {
  it('guarda várias versões e devolve a mais recente', () => {
    const v2 = { ...db010, version: db010.version + 1 };
    const reg = new RuleRegistry([db010, v2]);
    expect(reg.get('DB-010')?.version).toBe(db010.version + 1);
    expect(reg.get('DB-010', db010.version)).toBe(db010);
    expect(reg.latest()).toEqual([v2]);
    expect(() => reg.register(v2)).toThrow(RuleConfigError);
    expect(() => reg.register({ ...db010, version: 0 })).toThrow(RuleConfigError);
  });

  it('toda regra padrão tem template, versão e parâmetros documentados', () => {
    for (const r of DEFAULT_RULE_SET.rules) {
      expect(r.version).toBeGreaterThanOrEqual(1);
      expect(r.metrics.length).toBeGreaterThan(0);
      for (const p of Object.values(r.params)) expect(p.description.length).toBeGreaterThan(0);
    }
  });
});

describe('helpers de série', () => {
  it('runs quebra o trecho em buraco maior que maxGap', () => {
    const pts = [0, 1, 2, 10, 11].map((t) => ({ t: t * MIN, v: 1 }));
    const r = runs(pts, (p) => p.v === 1, 2 * MIN);
    expect(r.map((x) => x.durationMs)).toEqual([2 * MIN, 1 * MIN]);
    expect(longestRun(r)?.start).toBe(0);
  });

  it('combineByTime soma no mesmo instante', () => {
    const a = { metric: 'db_blocked_sessions' as const, labels: {}, points: [{ t: 1, v: 2 }] };
    const b = {
      ...a,
      points: [
        { t: 1, v: 3 },
        { t: 2, v: 1 },
      ],
    };
    expect(combineByTime([a, b], sum)).toEqual([
      { t: 1, v: 5 },
      { t: 2, v: 1 },
    ]);
  });

  it('formata duração e porcentagem em pt-BR', () => {
    expect(formatDuration(45_000)).toBe('45 s');
    expect(formatDuration(3 * MIN)).toBe('3 min');
    expect(formatDuration(65 * MIN)).toBe('1 h 5 min');
    expect(formatPercent(0.925)).toBe('92,5%');
  });
});
