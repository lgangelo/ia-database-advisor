import { describe, expect, it } from 'vitest';
import { END, MIN, SEC, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db010 } from './db-010';

const SET = { version: 1, rules: [db010] };
const C = 'sqlserver.activity';
const lbl = { collector: C };
const expected = [{ collector: C, intervalMs: 15 * SEC }];

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-010 — falha de coleta', () => {
  it('positivo (silêncio): coletor esperado sem dados há mais de 3 intervalos', () => {
    // Último dado 2 min antes do fim da janela; limite = 45 s.
    const r = run({
      expectedCollectors: expected,
      series: [series('db_active_sessions', [3, 3, 3], { labels: lbl, end: END - 2 * MIN })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.subject).toBe(C);
    expect(f.summary).toContain('não envia dados há 2 min');
    expect(f.evidence[0]).toMatchObject({
      ref: 'E1',
      kind: 'absence',
      values: { silenceMs: 2 * MIN, silenceCoversWholeWindow: false },
    });
    expect(f.evidence[1]?.values).toMatchObject({ limitMs: 45 * SEC });
  });

  it('positivo (falha explícita): 3 coletas seguidas com db_collector_up = 0', () => {
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', [1, 1, 0, 0, 0], { labels: lbl })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.summary).toBe(`O coletor ${C} falhou em 3 coletas seguidas e continua falhando.`);
    expect(f.evidence[0]?.points).toHaveLength(3);
    expect(f.evidence[0]?.values).toMatchObject({ failures: 3, ongoing: true });
  });

  it('negativo: coletor enviando e sem falhas', () => {
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', repeat(1, 20), { labels: lbl })],
    });
    expect(r.status).toBe('ok');
  });

  it('negativo: falhas isoladas não abrem finding', () => {
    const r = run({ series: [series('db_collector_up', [0, 1, 0, 0, 1, 0], { labels: lbl })] });
    expect(r.status).toBe('ok');
  });

  it('borda: silêncio exatamente no limite não dispara; 1 ms além dispara', () => {
    const at = (end: number) =>
      run({
        expectedCollectors: expected,
        series: [series('db_collector_up', [1], { labels: lbl, end })],
      }).status;
    expect(at(END - 45 * SEC)).toBe('ok');
    expect(at(END - 45 * SEC - 1)).toBe('triggered');
  });

  it('borda: 2 falhas seguidas não disparam, 3 disparam; parâmetro ajustável', () => {
    const two = { series: [series('db_collector_up', [1, 0, 0, 1], { labels: lbl })] };
    expect(run(two).status).toBe('ok');
    const r = evaluate(input(two), SET, { params: { 'DB-010': { minConsecutiveFailures: 2 } } });
    expect(r.findings[0]?.summary).toBe(`O coletor ${C} falhou em 2 coletas seguidas.`);
    expect(r.findings[0]?.params.minConsecutiveFailures).toEqual({ value: 2, provisional: false });
  });

  it('dados ausentes: coletor esperado sem nenhuma amostra na janela', () => {
    const r = run({ expectedCollectors: expected, series: [] });
    expect(r.status).toBe('triggered');
    expect(r.findings[0]?.summary).toBe(
      `O coletor ${C} não enviou dados em toda a janela de 15 min.`,
    );
    expect(r.findings[0]?.evidence[0]?.values).toMatchObject({
      lastSeenAt: null,
      silenceCoversWholeWindow: true,
    });
  });

  it('dados ausentes: sem coletores esperados nem séries → insufficient_data', () => {
    expect(run({ series: [] }).status).toBe('insufficient_data');
  });

  it('dado fora da janela não conta como recente', () => {
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', [1], { labels: lbl, end: END - 20 * MIN })],
    });
    expect(r.findings[0]?.evidence[0]?.values).toMatchObject({ lastSeenAt: null });
  });

  it('um finding por coletor, com dedupKey estável', () => {
    const other = { collector: 'sqlserver.waits' };
    const r = run({
      expectedCollectors: [...expected, { collector: 'sqlserver.waits', intervalMs: 5 * MIN }],
      series: [
        series('db_collector_up', [0, 0, 0], { labels: lbl }),
        series('db_collector_up', [1], { labels: other }),
      ],
    });
    expect(r.findings.map((f) => f.dedupKey)).toEqual([`DB-010:inst-1:${C}`]);
  });
});
