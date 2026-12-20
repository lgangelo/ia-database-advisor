import { describe, expect, it } from 'vitest';
import { END, MIN, SEC, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db001 } from './db-001';

const SET = { version: 1, rules: [db001] };

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-001 — banco indisponível', () => {
  it('positivo: db_up = 0 por 2 min e ainda caído', () => {
    // 15 s por amostra: 9 zeros = 2 min contínuos até o fim da janela.
    const r = run({ series: [series('db_up', [...repeat(1, 10), ...repeat(0, 9)])] });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('CRITICAL');
    expect(f.dimension).toBe('disponibilidade');
    expect(f.dedupKey).toBe('DB-001:inst-1:instance');
    expect(f.summary).toBe(
      `A instância ficou inacessível para o agente por 2 min, a partir de ${new Date(END - 2 * MIN).toISOString()} e continuava inacessível na última coleta.`,
    );
    expect(f.evidence[0]).toMatchObject({
      ref: 'E1',
      kind: 'series',
      metric: 'db_up',
      values: { downMs: 2 * MIN, ongoing: true, recoveredAt: null },
    });
    expect(f.evidence[0]?.points).toHaveLength(9);
  });

  it('positivo: queda já recuperada informa a volta', () => {
    const r = run({ series: [series('db_up', [1, ...repeat(0, 6), 1, 1])] });
    const f = r.findings[0]!;
    expect(f.evidence[0]?.values).toMatchObject({ ongoing: false, downMs: 75 * SEC });
    expect(f.summary).toContain(`voltou em ${new Date(END - 15 * SEC).toISOString()}`);
  });

  it('negativo: sempre disponível', () => {
    expect(run({ series: [series('db_up', repeat(1, 40))] }).status).toBe('ok');
  });

  it('negativo: quedas curtas não abrem finding', () => {
    const r = run({ series: [series('db_up', [1, 0, 0, 1, 0, 1, 0, 0, 0, 1])] });
    expect(r).toMatchObject({ status: 'ok', reason: expect.stringContaining('3 queda(s)') });
  });

  it('borda: exatamente minDownMs dispara; 1 amostra a menos não', () => {
    // 5 zeros a cada 15 s = 60 s (limite); 4 zeros = 45 s.
    expect(run({ series: [series('db_up', [1, ...repeat(0, 5), 1])] }).status).toBe('triggered');
    expect(run({ series: [series('db_up', [1, ...repeat(0, 4), 1])] }).status).toBe('ok');
  });

  it('borda: várias séries no mesmo instante, vale a pior', () => {
    const r = run({
      series: [
        series('db_up', repeat(1, 8), { labels: { collector: 'a' } }),
        series('db_up', [1, 1, 1, ...repeat(0, 5)], { labels: { collector: 'b' } }),
      ],
    });
    expect(r.status).toBe('triggered');
  });

  it('dados ausentes: buraco maior que maxGapMs quebra o trecho', () => {
    // Zeros separados por 4 min sem amostra: dois trechos de 15 s, nenhum de 60 s.
    const r = run({
      series: [series('db_up', [0, 0, ...repeat(null, 16), 0, 0])],
    });
    expect(r.status).toBe('ok');
    // Com maxGapMs maior, o mesmo dado vira uma queda contínua.
    const loose = evaluate(
      input({ series: [series('db_up', [0, 0, ...repeat(null, 16), 0, 0])] }),
      SET,
      {
        params: { 'DB-001': { maxGapMs: 5 * MIN } },
      },
    );
    expect(loose.findings).toHaveLength(1);
  });

  it('dados ausentes: sem db_up na janela → insufficient_data', () => {
    expect(run({ series: [] }).status).toBe('insufficient_data');
    const old = series('db_up', repeat(0, 10), { end: END - 30 * MIN });
    expect(run({ series: [old] }).status).toBe('insufficient_data');
  });
});
