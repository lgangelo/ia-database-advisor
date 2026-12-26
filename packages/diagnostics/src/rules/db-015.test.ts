import { describe, expect, it } from 'vitest';
import { input, MIN, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import type { EvaluationInput } from '../series';
import { db015 } from '.';

const GB = 1024 ** 3;
type S = EvaluationInput['series'];
const o = { stepMs: MIN };
const run = (list: S) =>
  evaluate(input({ series: list, server: { name: 'srv-01' } }), { version: 1, rules: [db015] })
    .results[0]!;

/** Memória ocupada e swap usada (0 a 1) em cada minuto; swapGb = 0 é servidor sem swap. */
const memory = (used: number[], swap: number, swapGb = 8): S => [
  series('host_memory_total_bytes', repeat(100 * GB, used.length), o),
  series(
    'host_memory_available_bytes',
    used.map((u) => (1 - u) * 100 * GB),
    o,
  ),
  series('host_swap_total_bytes', repeat(swapGb * GB, used.length), o),
  series('host_swap_used_bytes', repeat(swap * swapGb * GB, used.length), o),
];
const cpu = (used: number[], load: number, cpus = 4): S => [
  series('host_cpu_usage_ratio', used, o),
  series('host_load1', repeat(load, used.length), o),
  series('host_cpu_count', repeat(cpus, used.length), o),
];
const flat = (v: number, n = 16) => Array.from({ length: n }, () => v);
const subjects = (list: S) => run(list).findings.map((f) => f.subject);
const calm = { memory: memory(flat(0.5), 0), cpu: cpu(flat(0.2), 1) };

describe('DB-015 servidor sem folga', () => {
  it('memória no fim E swap em uso por 15 min: MEDIUM', () => {
    const r = run([...memory(flat(0.95), 0.6), ...calm.cpu]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ subject: 'memoria', severity: 'MEDIUM' });
    expect(r.findings[0]!.summary).toContain('srv-01 está com 95,0% da memória ocupada');
    expect(r.status === 'triggered' && r.cleared?.map((c) => c.subject)).toEqual(['cpu']);
  });

  it('um sinal só não basta', () => {
    expect(run([...memory(flat(0.95), 0.1), ...calm.cpu]).status).toBe('ok');
    expect(run([...memory(flat(0.7), 0.9), ...calm.cpu]).status).toBe('ok');
    expect(run([...calm.memory, ...cpu(flat(0.99), 5)]).status).toBe('ok');
    expect(run([...calm.memory, ...cpu(flat(0.5), 20)]).status).toBe('ok');
  });

  it('servidor sem swap não abre por memória', () => {
    expect(run([...memory(flat(0.97), 0, 0), ...calm.cpu]).status).toBe('ok');
  });

  it('CPU no topo com fila: abre em 15 min, não em 14, e um respiro zera a conta', () => {
    expect(subjects([...calm.memory, ...cpu(flat(0.95), 8)])).toEqual(['cpu']);
    expect(run([...calm.memory, ...cpu([0.1, ...flat(0.95, 15)], 8)]).status).toBe('ok');
    expect(
      run([...calm.memory, ...cpu([...flat(0.95, 10), 0.3, ...flat(0.95, 10)], 8)]).status,
    ).toBe('ok');
  });

  it('falta de dado: nada medido não conclui; metade medida só responde pela sua parte', () => {
    expect(run([]).status).toBe('insufficient_data');
    const half = run(calm.cpu);
    expect(half.findings).toEqual([]);
    expect(half.status === 'triggered' && half.cleared?.map((c) => c.subject)).toEqual(['cpu']);
  });
});
