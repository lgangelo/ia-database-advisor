import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db004 } from './db-004';

const SET = { version: 1, rules: [db004] };
const step = { stepMs: MIN };
const max = (n: number, len = 12) => series('db_connections_max', repeat(n, len), step);

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-004 — saturação de conexões', () => {
  it('positivo: 86–94% do limite por 6 min', () => {
    const r = run({
      series: [
        series('db_connections_total', [50, 60, 70, 80, 86, 93, 94, 90, 88, 93, 92], step),
        max(100, 11),
      ],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.dimension).toBe('capacidade');
    expect(f.summary).toBe(
      `As conexões ficaram em 85,0% ou mais do limite por 6 min, a partir de ${new Date(END - 6 * MIN).toISOString()} (pico de 94,0%: 94 de 100).`,
    );
    expect(f.evidence.map((e) => e.ref)).toEqual(['E1', 'E2', 'E3', 'E4']);
    expect(f.evidence[0]?.values).toMatchObject({
      peakRatio: 0.94,
      ongoing: true,
      reason: 'saturation',
    });
    expect(f.evidence[1]?.points).toHaveLength(7);
    expect(f.evidence[2]?.values).toEqual({ limitAtPeak: 100, limitMetric: 'db_connections_max' });
  });

  it('positivo: ≥ 95% por 1 min abre CRITICAL mesmo com trecho curto', () => {
    const r = run({
      series: [series('db_connections_total', [50, 50, 90, 96, 97, 50], step), max(100, 6)],
    });
    expect(r.findings[0]?.severity).toBe('CRITICAL');
    expect(r.findings[0]?.evidence[0]?.values).toMatchObject({
      reason: 'critical',
      criticalMs: MIN,
      durationMs: 2 * MIN,
    });
  });

  it('borda: pico isolado de 99% não é CRITICAL', () => {
    const spike = run({
      series: [series('db_connections_total', [50, 50, 99, 50, 50], step), max(100, 5)],
    });
    expect(spike.status).toBe('ok');
    const inHigh = run({
      series: [series('db_connections_total', [86, 86, 99, 86, 86, 86, 86], step), max(100, 7)],
    });
    expect(inHigh.findings[0]?.severity).toBe('HIGH');
  });

  it('negativo: uso alto mas abaixo do limiar', () => {
    const r = run({ series: [series('db_connections_total', repeat(84, 12), step), max(100)] });
    expect(r).toMatchObject({
      status: 'ok',
      reason: 'uso máximo de 84,0% do limite sem saturação sustentada',
    });
  });

  it('negativo: limite aumentado no meio da janela desfaz a saturação', () => {
    const r = run({
      series: [
        series('db_connections_total', repeat(90, 10), step),
        series('db_connections_max', [100, 100, 100, 200, 200, 200, 200, 200, 200, 200], step),
      ],
    });
    expect(r.status).toBe('ok');
  });

  it('borda: exatamente 85% por exatamente 5 min dispara; 4 min não', () => {
    const five = [80, ...repeat(85, 6), 80];
    const four = [80, ...repeat(85, 5), 80];
    expect(run({ series: [series('db_connections_total', five, step), max(100, 8)] }).status).toBe(
      'triggered',
    );
    expect(run({ series: [series('db_connections_total', four, step), max(100, 7)] }).status).toBe(
      'ok',
    );
  });

  it('dados ausentes: buraco maior que maxGapMs quebra a saturação', () => {
    const total = [90, 90, 90, null, null, null, null, 90, 90, 90];
    const r = run({ series: [series('db_connections_total', total, step), max(100, 10)] });
    expect(r.status).toBe('ok');
  });

  it('dados ausentes: sem limite ou sem conexões → insufficient_data', () => {
    expect(run({ series: [series('db_connections_total', repeat(95, 10), step)] })).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhuma amostra de db_connections_usable_max nem de db_connections_max',
    });
    expect(run({ series: [max(100)] }).status).toBe('insufficient_data');
  });

  it('dados ausentes: limite só informado depois das amostras não é usado', () => {
    const r = run({
      series: [
        series('db_connections_total', repeat(95, 3), { ...step, end: END - 5 * MIN }),
        series('db_connections_max', [100], step),
      ],
    });
    expect(r).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhum limite de conexões conhecido no instante das amostras',
    });
  });

  it('histerese: achado aberto só resolve com a última coleta abaixo de 80%', () => {
    const open = { openFindings: [{ ruleId: 'DB-004' as const, subject: 'instance' }] };
    const at = (last: number, opts = {}) =>
      evaluate(
        input({
          series: [series('db_connections_total', [...repeat(82, 11), last], step), max(100)],
        }),
        SET,
        opts,
      ).results[0]!;
    expect(at(82).status).toBe('ok');
    const kept = at(80, open);
    expect(kept.findings[0]).toMatchObject({ severity: 'HIGH' });
    expect(kept.findings[0]?.summary).toContain('ficaram em 80,0% ou mais do limite por 11 min');
    expect(kept.findings[0]?.evidence[0]?.values).toMatchObject({ reason: 'hysteresis' });
    expect(at(79, open)).toMatchObject({
      status: 'ok',
      reason: 'uso de 79,0% na última coleta, abaixo de 80,0%',
    });
  });

  it('SQL Server sem limite configurado (user connections = 0) → not_applicable', () => {
    const unlimited = [series('db_connections_total', repeat(32_000, 8), step), max(32_767, 8)];
    expect(run({ series: unlimited })).toMatchObject({
      status: 'not_applicable',
      reason: 'SQL Server sem limite de conexões configurado (user connections = 0)',
    });
    const pg = evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
        series: unlimited,
      }),
      SET,
    ).results[0]!;
    expect(pg.status).toBe('triggered');
  });

  describe('limite utilizável (db_connections_usable_max)', () => {
    const usable = (n: number, len = 8) =>
      series('db_connections_usable_max', repeat(n, len), step);

    it('é o denominador quando o agente o envia', () => {
      // 90 de 100 brutos = 90%; de 97 utilizáveis = 92,8% → também HIGH, mas com o limite certo.
      const r = run({
        series: [series('db_connections_total', repeat(90, 8), step), max(100, 8), usable(97)],
      });
      expect(r.status).toBe('triggered');
      expect(r.findings[0]?.summary).toContain('90 de 97');
      expect(r.findings[0]?.evidence[2]).toMatchObject({
        metric: 'db_connections_usable_max',
        values: { limitAtPeak: 97, limitMetric: 'db_connections_usable_max' },
      });
    });

    it('borda: 83 de 100 brutos não satura; 83 de 97 utilizáveis (85,6%) satura', () => {
      const total = series('db_connections_total', repeat(83, 8), step);
      expect(run({ series: [total, max(100, 8)] }).status).toBe('ok');
      expect(run({ series: [total, max(100, 8), usable(97)] }).status).toBe('triggered');
    });

    it('0 na coleta mais recente (sem limite configurado) → not_applicable', () => {
      const r = run({
        series: [
          series('db_connections_total', repeat(500, 8), step),
          series('db_connections_usable_max', [500, 500, 500, 0, 0, 0, 0, 0], step),
        ],
      });
      expect(r).toMatchObject({
        status: 'not_applicable',
        reason: 'sem limite de conexões configurado',
      });
    });

    it('com usable_max presente, os 32.767 do limite bruto não tornam a regra inaplicável', () => {
      const r = run({
        series: [series('db_connections_total', repeat(480, 8), step), max(32_767, 8), usable(500)],
      });
      expect(r.findings[0]?.severity).toBe('CRITICAL');
    });
  });
});
