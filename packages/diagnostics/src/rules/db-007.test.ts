import { describe, expect, it } from 'vitest';
import { END, MIN, baselineOf, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db007 } from './db-007';

const SET = { version: 1, rules: [db007] };
const Q = '0x8F3A2B1C4D5E6F70';
const step = (end = END) => ({ labels: { database: 'erp', query_id: Q }, stepMs: 10 * MIN, end });
const dur = (v: (number | null)[], end?: number) =>
  series('db_statement_duration_ms', v, step(end));
const execs = (v: (number | null)[], end?: number) =>
  series('db_statement_executions', v, step(end));
const readsS = (v: (number | null)[]) => series('db_statement_logical_reads', v, step());

function run(
  list: Parameters<typeof input>[0]['series'],
  engine: 'sqlserver' | 'postgresql' | 'oracle' = 'sqlserver',
) {
  return evaluate(
    input({ instance: { instanceId: 'inst-1', engine, capabilities: [] }, series: list }),
    SET,
  ).results[0]!;
}

describe('DB-007 — regressão SQL', () => {
  it('positivo: 120 ms → 400 ms nas 2 últimas coletas, com leituras subindo → MEDIUM com causa', () => {
    const r = run([
      dur([...repeat(120, 6), 400, 410]),
      execs(repeat(300, 8)),
      readsS([...repeat(2_000, 6), 90_000, 90_000]),
    ]);
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      severity: 'MEDIUM',
      dimension: 'performance',
      dedupKey: `DB-007:inst-1:erp:${Q}`,
    });
    expect(f.summary).toBe(
      `A consulta ${Q} do banco erp ficou 3,3× mais lenta: 400 ms por execução nas últimas 2 coletas, contra 120 ms antes (300 execuções na última coleta); as leituras lógicas por execução subiram 45×, sinal de mudança de plano.`,
    );
  });

  it('Oracle (query_id = SQL_ID, T-107) vale igual', () => {
    const lbl = { labels: { database: 'PDB1', query_id: '8zf9b3kq1v2xw' }, stepMs: 10 * MIN };
    const r = run(
      [
        series('db_statement_duration_ms', [...repeat(120, 6), 400, 410], lbl),
        series('db_statement_executions', repeat(300, 8), lbl),
      ],
      'oracle',
    );
    expect(r.findings[0]).toMatchObject({ severity: 'MEDIUM', subject: 'PDB1:8zf9b3kq1v2xw' });
  });

  it('positivo: 5× ou mais → HIGH (PostgreSQL também)', () => {
    const r = run([dur([...repeat(100, 5), 600, 700]), execs(repeat(50, 7))], 'postgresql');
    expect(r.findings[0]?.severity).toBe('HIGH');
  });

  it('negativo: estável, pico de uma coleta só, ou piora pequena em ms', () => {
    expect(run([dur(repeat(120, 8)), execs(repeat(300, 8))])).toMatchObject({
      status: 'ok',
      reason: '1 consulta(s) sem regressão na janela',
    });
    expect(run([dur([...repeat(120, 6), 900, 120]), execs(repeat(300, 8))]).status).toBe('ok');
    // 10 ms → 40 ms: 4×, mas só 30 ms a mais por execução.
    expect(run([dur([...repeat(10, 6), 40, 40]), execs(repeat(300, 8))]).status).toBe('ok');
  });

  it('borda: exatamente 2×, 50 ms, 10 execuções e 10 s a mais no total disparam', () => {
    // 2 coletas × 100 execuções × 50 ms = 10 s.
    expect(run([dur([...repeat(50, 6), 100, 100]), execs(repeat(100, 8))]).status).toBe(
      'triggered',
    );
    expect(run([dur([...repeat(50, 6), 99, 100]), execs(repeat(200, 8))]).status).toBe('ok');
    expect(run([dur([...repeat(50, 6), 100, 100]), execs(repeat(99, 8))]).status).toBe('ok');
    // 10 execuções lentas: 2 × 10 × 500 ms = 10 s.
    expect(run([dur([...repeat(50, 6), 550, 550]), execs(repeat(10, 8))]).status).toBe('triggered');
    expect(run([dur([...repeat(50, 6), 5_000, 5_000]), execs([...repeat(10, 7), 9])]).status).toBe(
      'ok',
    );
  });

  it('dados ausentes: linha de base curta, consulta fora do top 20 ou sem execuções → não avalia', () => {
    expect(run([dur([120, 120, 400, 400]), execs(repeat(300, 4))])).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhuma consulta atual com coletas suficientes para formar a linha de base',
    });
    // Última coleta há 30 min: saiu do top 20.
    expect(
      run([
        dur([...repeat(120, 6), 400, 400], END - 30 * MIN),
        execs(repeat(300, 8), END - 30 * MIN),
      ]).status,
    ).toBe('insufficient_data');
    // Sem a métrica de execuções: não abre finding.
    expect(run([dur([...repeat(120, 6), 400, 400])]).status).toBe('ok');
    expect(run([]).status).toBe('insufficient_data');
  });

  describe('linha de base histórica (v2)', () => {
    const SUBJECT = `erp:${Q}`;
    const withHistory = (
      list: Parameters<typeof input>[0]['series'],
      usual?: ReturnType<typeof baselineOf>,
    ) =>
      evaluate(input({ series: list }), SET, { baselines: usual ? { 'DB-007': usual } : {} })
        .results[0]!;

    it('consulta que sempre fica lenta nesse horário (habitual 380 ms) não vira regressão', () => {
      const r = withHistory(
        [dur([...repeat(120, 6), 400, 410]), execs(repeat(300, 8))],
        baselineOf({ [SUBJECT]: 380 }),
      );
      expect(r).toMatchObject({ status: 'ok', reason: '1 consulta(s) sem regressão na janela' });
    });

    it('histórico menor que a janela: vale a mediana da janela (o maior dos dois)', () => {
      const r = withHistory(
        [dur([...repeat(120, 6), 400, 410]), execs(repeat(300, 8))],
        baselineOf({ [SUBJECT]: 100 }),
      );
      expect(r.findings[0]?.summary).toContain('contra 120 ms antes');
      expect(r.findings[0]?.evidence.at(-1)?.values).toMatchObject({
        usualLevel: 100,
        fixedThreshold: 120,
        effectiveThreshold: 120,
        usedHistory: false,
      });
    });

    it('consulta que acabou de entrar no top 20: avaliada pelo histórico', () => {
      const r = withHistory(
        [dur([100, 400, 400]), execs(repeat(300, 3))],
        baselineOf({ [SUBJECT]: 100 }, { kind: 'daily', windows: 5 }),
      );
      expect(r.findings[0]?.severity).toBe('MEDIUM');
      expect(r.findings[0]?.summary).toContain(
        'contra 100 ms no mesmo horário dos dias anteriores',
      );
    });

    it('sem histórico: usa só a janela e registra o motivo', () => {
      const r = withHistory([dur([...repeat(120, 6), 400, 410]), execs(repeat(300, 8))]);
      expect(r.findings[0]?.evidence.at(-1)).toMatchObject({
        values: { baselineAvailable: false, fixedThreshold: 120, effectiveThreshold: 120 },
      });
      expect(r.findings[0]?.evidence.at(-1)?.description).toMatch(/^Sem linha de base histórica/);
    });
  });
});
