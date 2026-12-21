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
  it('positivo: 92–95% do limite por 6 min', () => {
    const r = run({
      series: [
        series('db_connections_total', [50, 60, 70, 80, 92, 93, 95, 94, 92, 93, 94], step),
        max(100, 11),
      ],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.dimension).toBe('capacidade');
    expect(f.summary).toBe(
      `As conexões ficaram em 90,0% ou mais do limite por 6 min, a partir de ${new Date(END - 6 * MIN).toISOString()} (pico de 95,0%: 95 de 100).`,
    );
    expect(f.evidence.map((e) => e.ref)).toEqual(['E1', 'E2', 'E3', 'E4']);
    expect(f.evidence[0]?.values).toMatchObject({ peakRatio: 0.95, ongoing: true });
    expect(f.evidence[1]?.points).toHaveLength(7);
    expect(f.evidence[2]?.values).toEqual({ limitAtPeak: 100 });
  });

  it('positivo: pico ≥ criticalRatio eleva para CRITICAL', () => {
    const r = run({
      series: [series('db_connections_total', repeat(99, 8), step), max(100, 8)],
    });
    expect(r.findings[0]?.severity).toBe('CRITICAL');
  });

  it('negativo: uso alto mas abaixo do limiar', () => {
    const r = run({ series: [series('db_connections_total', repeat(89, 12), step), max(100)] });
    expect(r).toMatchObject({
      status: 'ok',
      reason: 'uso máximo de 89,0% do limite sem saturação sustentada',
    });
  });

  it('negativo: limite aumentado no meio da janela desfaz a saturação', () => {
    const r = run({
      series: [
        series('db_connections_total', repeat(95, 10), step),
        series('db_connections_max', [100, 100, 100, 200, 200, 200, 200, 200, 200, 200], step),
      ],
    });
    expect(r.status).toBe('ok');
  });

  it('borda: exatamente 90% por exatamente 5 min dispara; 4 min não', () => {
    const five = [80, ...repeat(90, 6), 80];
    const four = [80, ...repeat(90, 5), 80];
    expect(run({ series: [series('db_connections_total', five, step), max(100, 8)] }).status).toBe(
      'triggered',
    );
    expect(run({ series: [series('db_connections_total', four, step), max(100, 7)] }).status).toBe(
      'ok',
    );
  });

  it('dados ausentes: buraco maior que maxGapMs quebra a saturação', () => {
    const total = [95, 95, 95, null, null, null, null, 95, 95, 95];
    const r = run({ series: [series('db_connections_total', total, step), max(100, 10)] });
    expect(r.status).toBe('ok');
  });

  it('dados ausentes: sem limite ou sem conexões → insufficient_data', () => {
    expect(run({ series: [series('db_connections_total', repeat(95, 10), step)] })).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhuma amostra de db_connections_max',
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
});
