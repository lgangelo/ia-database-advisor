import { describe, expect, it } from 'vitest';
import { END, MIN, SEC, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db001 } from './db-001';
import { db010 } from './db-010';

const SET = { version: 1, rules: [db010] };
const C = 'sqlserver.activity';
const lbl = { collector: C };
const expected = [{ collector: C, intervalMs: 15 * SEC }];
const perMinute = [{ collector: C, intervalMs: MIN }];
const step = { stepMs: MIN };

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-010 — falha de coleta', () => {
  it('positivo (silêncio): coletor esperado sem dados há mais de 5 min', () => {
    // Último dado 6 min antes do fim da janela; limite = max(3 × 15 s, 5 min) = 5 min.
    const r = run({
      expectedCollectors: expected,
      series: [series('db_active_sessions', [3, 3, 3], { labels: lbl, end: END - 6 * MIN })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.subject).toBe(C);
    expect(f.summary).toContain('não envia dados há 6 min');
    expect(f.evidence[0]).toMatchObject({
      ref: 'E1',
      kind: 'absence',
      values: { silenceMs: 6 * MIN, silenceCoversWholeWindow: false },
    });
    expect(f.evidence[1]?.values).toMatchObject({ limitMs: 5 * MIN });
  });

  it('borda: com intervalo longo vale 3 intervalos (acima do piso)', () => {
    const at = (end: number) =>
      run({
        expectedCollectors: [{ collector: C, intervalMs: 3 * MIN }],
        series: [series('db_collector_up', [1], { labels: lbl, end })],
      }).status;
    expect(at(END - 9 * MIN)).toBe('ok');
    expect(at(END - 9 * MIN - 1)).toBe('triggered');
  });

  it('positivo (falha explícita): 3 coletas seguidas (3 min) com db_collector_up = 0', () => {
    const r = run({
      expectedCollectors: perMinute,
      series: [series('db_collector_up', [1, 1, 0, 0, 0], { labels: lbl, ...step })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.summary).toBe(`O coletor ${C} falhou em 3 coletas seguidas e continua falhando.`);
    expect(f.evidence[0]?.points).toHaveLength(3);
    expect(f.evidence[0]?.values).toMatchObject({ failures: 3, failingMs: 3 * MIN, ongoing: true });
  });

  it('borda: com coleta de 15 s, 3 falhas não bastam; vale o piso de 3 min', () => {
    const fails = (n: number) =>
      run({
        expectedCollectors: expected,
        series: [series('db_collector_up', [1, ...repeat(0, n)], { labels: lbl })],
      }).status;
    expect(fails(3)).toBe('ok');
    expect(fails(11)).toBe('ok');
    expect(fails(12)).toBe('triggered');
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
    expect(at(END - 5 * MIN)).toBe('ok');
    expect(at(END - 5 * MIN - 1)).toBe('triggered');
  });

  it('borda: 2 falhas seguidas não disparam, 3 disparam; parâmetro ajustável', () => {
    const two = { series: [series('db_collector_up', [1, 0, 0, 1], { labels: lbl, ...step })] };
    expect(run(two).status).toBe('ok');
    const three = {
      series: [series('db_collector_up', [1, 0, 0, 0, 1], { labels: lbl, ...step })],
    };
    expect(run(three).status).toBe('triggered');
    const r = evaluate(input(two), SET, {
      params: { 'DB-010': { minConsecutiveFailures: 2, minFailureMs: 2 * MIN } },
    });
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
      expectedCollectors: [...perMinute, { collector: 'sqlserver.waits', intervalMs: 5 * MIN }],
      series: [
        series('db_collector_up', [0, 0, 0], { labels: lbl, ...step }),
        series('db_collector_up', [1], { labels: other }),
      ],
    });
    expect(r.findings.map((f) => f.dedupKey)).toEqual([`DB-010:inst-1:${C}`]);
  });

  describe('com a DB-001 ativa no banco', () => {
    const failing = series('db_collector_up', [1, 0, 0, 0, 0], { labels: lbl, ...step });

    it('não abre falha explícita quando a DB-001 disparou na mesma avaliação', () => {
      const report = evaluate(
        input({
          expectedCollectors: perMinute,
          series: [failing, series('db_up', [1, 0, 0, 0, 0], step)],
        }),
        { version: 1, rules: [db001, db010] },
      );
      expect(report.results.map((r) => r.status)).toEqual(['triggered', 'not_applicable']);
      expect(report.results[1]).toMatchObject({
        reason: 'falha de coleta em 1 coletor(es) atribuída à DB-001 (banco indisponível)',
      });
    });

    it('não abre falha explícita quando há achado DB-001 aberto', () => {
      const r = evaluate(input({ expectedCollectors: perMinute, series: [failing] }), SET, {
        openFindings: [{ ruleId: 'DB-001', subject: 'instance' }],
      }).results[0]!;
      expect(r.status).toBe('not_applicable');
    });

    it('o silêncio continua abrindo achado', () => {
      const r = evaluate(input({ expectedCollectors: perMinute, series: [] }), SET, {
        openFindings: [{ ruleId: 'DB-001', subject: 'instance' }],
      }).results[0]!;
      expect(r.findings[0]?.severity).toBe('HIGH');
    });
  });

  // E09-17: com o banco fora, o agente PostgreSQL só manda postgresql.instance com db_up = 0 e
  // db_collector_up = 0 (agent/internal/collectors/postgresql, TestDatabaseOutageAndRecovery);
  // os coletores rápidos ficam em silêncio até o banco voltar.
  describe('banco caído, como o agente reporta', () => {
    const pg = { instanceId: 'inst-1', engine: 'postgresql' as const, capabilities: [] };
    const inst = { collector: 'postgresql.instance' };
    const sess = { collector: 'postgresql.sessions' };
    const expectedPg = [
      { collector: inst.collector, intervalMs: MIN },
      { collector: sess.collector, intervalMs: MIN },
    ];
    const down = [...repeat(1, 4), ...repeat(0, 6)]; // seis coletas seguidas com o banco fora
    const outage = [
      series('db_up', down, step),
      series('db_collector_up', down, { labels: inst, ...step }),
      series('db_collector_up', repeat(1, 4), { labels: sess, ...step, end: END - 6 * MIN }),
    ];

    it('com a DB-001: o silêncio dos coletores abre achado; a falha da instância fica com a DB-001', () => {
      const report = evaluate(
        input({ instance: pg, expectedCollectors: expectedPg, series: outage }),
        {
          version: 1,
          rules: [db001, db010],
        },
      );
      expect(report.results.map((r) => r.status)).toEqual(['triggered', 'triggered']);
      expect(report.results[1]!.findings.map((f) => [f.subject, f.severity])).toEqual([
        [sess.collector, 'HIGH'],
      ]);
    });

    it('sem a DB-001: a falha explícita da instância aparece, ainda em curso', () => {
      const r = evaluate(
        input({ instance: pg, expectedCollectors: expectedPg, series: outage }),
        SET,
      ).results[0]!;
      expect(r.findings.map((f) => [f.subject, f.severity])).toEqual([
        [inst.collector, 'MEDIUM'],
        [sess.collector, 'HIGH'],
      ]);
      expect(r.findings[0]!.evidence[0]?.values).toMatchObject({ failures: 6, ongoing: true });
    });

    it('o banco volta: a coleta retoma, o silêncio some e a falha deixa de estar em curso', () => {
      const back = [...repeat(1, 3), ...repeat(0, 5), 1, 1];
      const r = evaluate(
        input({
          instance: pg,
          expectedCollectors: expectedPg,
          series: [
            series('db_up', back, step),
            series('db_collector_up', back, { labels: inst, ...step }),
            series('db_collector_up', [1, 1, 1, ...repeat(null, 5), 1, 1], {
              labels: sess,
              ...step,
            }),
          ],
        }),
        SET,
      ).results[0]!;
      expect(r.findings.map((f) => f.subject)).toEqual([inst.collector]);
      expect(r.findings[0]!.summary).not.toContain('continua falhando');
      expect(r.findings[0]!.evidence[0]?.values).toMatchObject({ failures: 5, ongoing: false });
    });
  });
});
