import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db005 } from './db-005';

const SET = { version: 1, rules: [db005] };
const GIB = 1024 ** 3;
const HOUR = 60 * MIN;
// Uma amostra a cada 30 min por 6 h = 13 amostras.
const size = (database: string, values: (number | null)[]) =>
  series('db_database_size_bytes', values, { labels: { database }, stepMs: 30 * MIN });
const ramp = (from: number, to: number, n = 13) =>
  Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-005 — crescimento acelerado', () => {
  it('positivo: 10 GiB → 12 GiB em 6 h (20%) → MEDIUM', () => {
    const r = run({ series: [size('erp', ramp(10 * GIB, 12 * GIB))] });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      severity: 'MEDIUM',
      dimension: 'capacidade',
      dedupKey: 'DB-005:inst-1:erp',
    });
    expect(f.summary).toBe(
      'O banco erp cresceu 2 GiB (20,0%) em 6 h, de 10 GiB para 12 GiB; nesse ritmo, 8 GiB por dia.',
    );
    expect(f.evidence[0]?.values).toMatchObject({ growthBytes: 2 * GIB, bytesPerDay: 8 * GIB });
  });

  it('positivo: crescimento de 50% ou mais → HIGH; um achado por banco', () => {
    const r = run({
      series: [size('erp', ramp(4 * GIB, 6 * GIB)), size('fiscal', ramp(10 * GIB, 12 * GIB))],
    });
    expect(r.findings.map((f) => [f.subject, f.severity])).toEqual([
      ['erp', 'HIGH'],
      ['fiscal', 'MEDIUM'],
    ]);
  });

  it('negativo: crescimento lento ou banco encolhendo', () => {
    const r = run({
      series: [size('erp', ramp(100 * GIB, 101 * GIB)), size('logs', ramp(20 * GIB, 15 * GIB))],
    });
    expect(r).toMatchObject({
      status: 'ok',
      reason: '2 banco(s) sem crescimento acelerado na janela',
    });
  });

  it('borda: 10% exatos e 1 GiB exato disparam; abaixo de qualquer um, não', () => {
    expect(run({ series: [size('a', ramp(10 * GIB, 11 * GIB))] }).status).toBe('triggered');
    expect(run({ series: [size('a', ramp(10 * GIB, 10.99 * GIB))] }).status).toBe('ok');
    // 50% de um banco pequeno, mas só 512 MiB: não dispara.
    expect(run({ series: [size('a', ramp(GIB, 1.5 * GIB))] }).status).toBe('ok');
  });

  it('borda: exatamente 3 h de amostras mede; menos que isso não', () => {
    const three = [...repeat(null, 6), ...ramp(10 * GIB, 12 * GIB, 7)];
    expect(run({ series: [size('a', three)] }).status).toBe('triggered');
    const less = [...repeat(null, 7), ...ramp(10 * GIB, 12 * GIB, 6)];
    expect(run({ series: [size('a', less)] }).status).toBe('insufficient_data');
  });

  it('dados ausentes: sem a métrica ou só amostras antigas → insufficient_data', () => {
    expect(run({ series: [] })).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhum banco com 3 h ou mais de amostras de tamanho na janela',
    });
    const old = series('db_database_size_bytes', ramp(GIB, 9 * GIB), {
      labels: { database: 'a' },
      stepMs: 30 * MIN,
      end: END - 7 * HOUR,
    });
    expect(run({ series: [old] }).status).toBe('insufficient_data');
  });
});
