import { describe, expect, it } from 'vitest';
import { END, MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db002 } from './db-002';

const SET = { version: 1, rules: [db002] };
const step = { stepMs: MIN };

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-002 — sessões bloqueadas', () => {
  it('positivo: bloqueio contínuo por 4 min em dois bancos', () => {
    const r = run({
      series: [
        series('db_blocked_sessions', [0, 0, 2, 3, 4, 2, 1], {
          labels: { database: 'erp' },
          ...step,
        }),
        series('db_blocked_sessions', [0, 0, 0, 1, 1, 0, 0], {
          labels: { database: 'fiscal' },
          ...step,
        }),
      ],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.dimension).toBe('concorrencia');
    expect(f.summary).toBe(
      `Houve sessões bloqueadas por 4 min seguidos, a partir de ${new Date(END - 4 * MIN).toISOString()}, com pico de 5 sessão(ões) (bancos: erp, fiscal).`,
    );
    expect(f.evidence[0]?.values).toMatchObject({ peak: 5, durationMs: 4 * MIN, ongoing: true });
    expect(f.evidence[0]?.points?.map((p) => p.v)).toEqual([2, 4, 5, 2, 1]);
    expect(f.evidence[1]?.values).toEqual({ erp: 4, fiscal: 1 });
  });

  it('positivo: pico acima de highBlockedSessions eleva para HIGH', () => {
    const r = run({ series: [series('db_blocked_sessions', [1, 12, 3, 0], step)] });
    expect(r.findings[0]?.severity).toBe('HIGH');
    expect(r.findings[0]?.evidence[1]?.values).toEqual({ '(instância)': 12 });
  });

  it('negativo: sem bloqueio', () => {
    expect(run({ series: [series('db_blocked_sessions', repeat(0, 15), step)] }).status).toBe('ok');
  });

  it('negativo: bloqueios curtos e intercalados', () => {
    const r = run({ series: [series('db_blocked_sessions', [3, 0, 5, 1, 0, 2, 0], step)] });
    expect(r.status).toBe('ok');
  });

  it('borda: exatamente minDurationMs dispara; abaixo não', () => {
    expect(run({ series: [series('db_blocked_sessions', [0, 1, 1, 1, 0], step)] }).status).toBe(
      'triggered',
    );
    expect(run({ series: [series('db_blocked_sessions', [0, 1, 1, 0], step)] }).status).toBe('ok');
  });

  it('borda: minBlockedSessions ajustável por chamada', () => {
    const i = input({ series: [series('db_blocked_sessions', [2, 2, 2, 2], step)] });
    expect(evaluate(i, SET).findings).toHaveLength(1);
    expect(
      evaluate(i, SET, { params: { 'DB-002': { minBlockedSessions: 3 } } }).findings,
    ).toHaveLength(0);
  });

  it('dados ausentes: buraco maior que maxGapMs quebra o bloqueio', () => {
    // Amostras a cada minuto com 4 min sem coleta no meio: nenhum trecho chega a 2 min.
    const r = run({
      series: [series('db_blocked_sessions', [1, 1, null, null, null, 1, 1], step)],
    });
    expect(r.status).toBe('ok');
  });

  it('dados ausentes: sem a métrica na janela → insufficient_data', () => {
    expect(run({ series: [series('db_up', [1, 1])] }).status).toBe('insufficient_data');
  });
});
