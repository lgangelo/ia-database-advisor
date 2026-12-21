import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db003 } from './db-003';

const SET = { version: 1, rules: [db003] };
const step = { stepMs: MIN };
const deadlocks = (values: (number | null)[]) => series('db_deadlocks_total', values, step);

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-003 — deadlocks recorrentes', () => {
  it('positivo: deadlocks em 3 coletas diferentes → MEDIUM', () => {
    const r = run({ series: [deadlocks([10, 10, 11, 11, 13, 13, 14, 14])] });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      severity: 'MEDIUM',
      dimension: 'concorrencia',
      dedupKey: 'DB-003:inst-1:instance',
    });
    expect(f.summary).toBe(
      `Ocorreram 4 deadlock(s) em 3 coleta(s) diferentes nos últimos 15 min, o último registrado em ${new Date(END - MIN).toISOString()}.`,
    );
    expect(f.evidence[0]?.points?.map((p) => p.v)).toEqual([1, 2, 1]);
  });

  it('positivo: mais de 5 por minuto num intervalo → HIGH, mesmo num episódio só', () => {
    const r = run({ series: [deadlocks([0, 0, 0, 6, 6, 6])] });
    expect(r.findings[0]?.severity).toBe('HIGH');
    expect(r.findings[0]?.summary).toContain('pico de 6 por minuto');
  });

  it('negativo: contador parado', () => {
    expect(run({ series: [deadlocks(repeat(42, 10))] })).toMatchObject({
      status: 'ok',
      reason: 'nenhum deadlock na janela',
    });
  });

  it('borda: um episódio isolado não é recorrente; dois são', () => {
    expect(run({ series: [deadlocks([0, 0, 2, 2, 2])] })).toMatchObject({
      status: 'ok',
      reason: '2 deadlock(s) em 1 coleta(s), abaixo da recorrência',
    });
    expect(run({ series: [deadlocks([0, 1, 1, 2, 2])] }).status).toBe('triggered');
  });

  it('borda: exatamente 5 por minuto não é HIGH; 10 em 2 min também não', () => {
    expect(run({ series: [deadlocks([0, 5, 5])] }).status).toBe('ok');
    const slow = run({ series: [series('db_deadlocks_total', [0, 10], { stepMs: 2 * MIN })] });
    expect(slow.status).toBe('ok');
  });

  it('reset do contador conta o valor novo, não um aumento negativo', () => {
    const r = run({ series: [deadlocks([500, 501, 0, 1, 1])] });
    expect(r.findings[0]?.evidence[0]?.points?.map((p) => p.v)).toEqual([1, 1]);
  });

  it('dados ausentes: menos de duas amostras → insufficient_data', () => {
    expect(run({ series: [] }).status).toBe('insufficient_data');
    expect(run({ series: [deadlocks([3])] }).status).toBe('insufficient_data');
  });

  it('dados ausentes: buraco de coleta junta o aumento num intervalo maior', () => {
    // 12 deadlocks em 4 min sem amostras no meio: 3 por minuto, um intervalo só → ok.
    expect(run({ series: [deadlocks([0, null, null, null, 12])] }).status).toBe('ok');
  });
});
