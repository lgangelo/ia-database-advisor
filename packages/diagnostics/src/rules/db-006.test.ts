import { describe, expect, it } from 'vitest';
import { END, MIN, input, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db006 } from './db-006';

const SET = { version: 1, rules: [db006] };
const step = { stepMs: MIN };
/** Contador de espera (ms) de uma classe, a partir de quantas tarefas esperaram em cada minuto. */
function waits(waitClass: string, tasksPerMinute: (number | null)[], start = 1_000_000) {
  let acc = start;
  const values = [acc as number | null];
  for (const n of tasksPerMinute) {
    if (n === null) values.push(null);
    else {
      acc += n * MIN;
      values.push(acc);
    }
  }
  return series('db_wait_duration_ms', values, { labels: { wait_class: waitClass }, ...step });
}
const flat = (n: number, len: number) => Array.from({ length: len }, () => n);

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-006 — waits elevados', () => {
  it('positivo: 3 tarefas esperando por 6 min, lock dominante → MEDIUM', () => {
    const r = run({
      series: [waits('lock', [0, 0, ...flat(2, 7)]), waits('disk_io', [0, 0, ...flat(1, 7)])],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dimension: 'performance' });
    expect(f.summary).toBe(
      `Em média, 3,0 tarefa(s) ficaram esperando ao mesmo tempo por 6 min, a partir de ${new Date(END - 6 * MIN).toISOString()} (pico de 3,0); principais classes de espera: lock (67%), disk_io (33%).`,
    );
    expect(f.evidence[1]?.values).toEqual({ lock: 2, disk_io: 1 });
  });

  it('positivo: 8 ou mais por 5 min → HIGH', () => {
    const r = run({ series: [waits('cpu', [1, ...flat(9, 6)])] });
    expect(r.findings[0]?.severity).toBe('HIGH');
  });

  it('negativo: espera baixa ou pico curto', () => {
    expect(run({ series: [waits('cpu', flat(1, 10))] }).status).toBe('ok');
    expect(run({ series: [waits('lock', [0, 0, 20, 20, 0, 0])] })).toMatchObject({
      status: 'ok',
      reason: 'no máximo 20,0 tarefa(s) esperando em média, sem espera alta sustentada',
    });
  });

  it('borda: exatamente 2 por exatamente 5 min dispara; 4 min não', () => {
    expect(run({ series: [waits('lock', [0, ...flat(2, 6), 0])] }).status).toBe('triggered');
    expect(run({ series: [waits('lock', [0, ...flat(2, 5), 0])] }).status).toBe('ok');
  });

  it('reset do contador (reinício da instância) não gera espera negativa', () => {
    const reset = series('db_wait_duration_ms', [5_000_000, 5_060_000, 0, 60_000, 120_000], {
      labels: { wait_class: 'lock' },
      ...step,
    });
    const r = run({ series: [reset] });
    expect(r.status).toBe('ok');
  });

  it('PostgreSQL (estimado por amostragem, T-98) vale igual; Oracle não se aplica', () => {
    const on = (engine: 'postgresql' | 'oracle') =>
      evaluate(
        input({
          instance: { instanceId: 'inst-1', engine, capabilities: [] },
          series: [waits('lock', flat(5, 10))],
        }),
        SET,
      ).results[0]!;
    expect(on('postgresql').status).toBe('triggered');
    expect(on('oracle').status).toBe('not_applicable');
  });

  it('reinício do agente no PostgreSQL zera o contador: conta como reset', () => {
    const restarted = series(
      'db_wait_duration_ms',
      [0, 180_000, 360_000, 0, 180_000, 360_000, 540_000],
      {
        labels: { wait_class: 'lock' },
        ...step,
      },
    );
    const r = evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
        series: [restarted],
      }),
      SET,
    ).results[0]!;
    // 3 tarefas por minuto, com o zero do reinício contado como 0: nenhum trecho de 5 min.
    expect(r.status).toBe('ok');
  });

  it('dados ausentes: sem a métrica ou uma amostra só → insufficient_data', () => {
    expect(run({ series: [] }).status).toBe('insufficient_data');
    expect(
      run({ series: [series('db_wait_duration_ms', [1], { labels: { wait_class: 'lock' } })] })
        .status,
    ).toBe('insufficient_data');
  });

  it('dados ausentes: buraco maior que maxGapMs quebra o trecho', () => {
    // 3 min de espera alta, 4 min sem coleta, mais 3 min: nenhum trecho chega a 5 min.
    const r = run({ series: [waits('lock', [3, 3, 3, null, null, null, null, 3, 3, 3])] });
    expect(r.status).toBe('ok');
  });
});
