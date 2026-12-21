import { describe, expect, it } from 'vitest';
import { MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db009 } from './db-009';

const SET = { version: 1, rules: [db009] };
const step = { stepMs: 5 * MIN };
const PG: { instanceId: string; engine: 'postgresql' | 'sqlserver'; capabilities: string[] } = {
  instanceId: 'inst-1',
  engine: 'postgresql',
  capabilities: [],
};
const tbl = (table: string, database = 'erp') => ({ labels: { database, table }, ...step });
const mod = (table: string, v: (number | null)[], db?: string) =>
  series('db_table_stats_modified_rows', v, tbl(table, db));
const live = (table: string, v: (number | null)[], db?: string) =>
  series('db_table_live_rows', v, tbl(table, db));
const age = (table: string, v: (number | null)[]) => series('db_table_stats_age_ms', v, tbl(table));

function run(seriesList: Parameters<typeof input>[0]['series'], engine = PG) {
  return evaluate(input({ instance: engine, series: seriesList }), SET).results[0]!;
}

describe('DB-009 — estatísticas potencialmente desatualizadas', () => {
  it('positivo: 30% modificadas há 40 min → LOW, um finding por banco', () => {
    const r = run([
      mod('public.pedidos', repeat(300_000, 9)),
      live('public.pedidos', repeat(1_000_000, 9)),
      age('public.pedidos', [...repeat(null, 8), 6 * 60 * MIN]),
    ]);
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      severity: 'LOW',
      dimension: 'performance',
      dedupKey: 'DB-009:inst-1:erp',
    });
    expect(f.summary).toBe(
      'No banco erp, 1 tabela(s) tiveram mais linhas modificadas do que o otimizador conhece desde a última atualização de estatísticas: public.pedidos (30,0% modificadas, última atualização há 6 h).',
    );
  });

  it('positivo: mais modificadas que linhas → MEDIUM; tabela nunca analisada aparece', () => {
    const r = run([mod('public.log', repeat(50_000, 9)), live('public.log', repeat(20_000, 9))]);
    expect(r.findings[0]?.severity).toBe('MEDIUM');
    expect(r.findings[0]?.summary).toContain('public.log (250,0% modificadas, nunca analisada)');
  });

  it('negativo: poucas linhas modificadas ou tabela pequena', () => {
    expect(
      run([mod('public.a', repeat(1_000, 9)), live('public.a', repeat(1_000_000, 9))]),
    ).toMatchObject({ status: 'ok', reason: '1 tabela(s) com estatísticas em dia' });
    // 100% modificadas, mas só 5 mil linhas.
    expect(
      run([mod('public.b', repeat(5_000, 9)), live('public.b', repeat(5_000, 9))]).status,
    ).toBe('ok');
  });

  it('borda: acima do limiar por exatamente 30 min dispara; 25 min não; autoanalyze zera', () => {
    const at = (n: number) =>
      run([
        mod('public.a', [...repeat(0, 12 - n), ...repeat(300_000, n)]),
        live('public.a', repeat(1_000_000, 12)),
      ]).status;
    expect(at(7)).toBe('triggered'); // 7 coletas a cada 5 min = 30 min
    expect(at(6)).toBe('ok');
    // Analisada na última coleta (modificadas voltam a 0): resolve.
    expect(
      run([mod('public.a', [...repeat(300_000, 11), 0]), live('public.a', repeat(1_000_000, 12))])
        .status,
    ).toBe('ok');
  });

  it('SQL Server e Oracle ainda não têm a métrica: não se aplica', () => {
    const ss = { ...PG, engine: 'sqlserver' as const };
    expect(run([], ss).status).toBe('not_applicable');
  });

  it('dados ausentes: sem a métrica ou sem as linhas da tabela → insufficient_data', () => {
    expect(run([]).status).toBe('insufficient_data');
    expect(run([mod('public.a', repeat(300_000, 9))])).toMatchObject({
      status: 'insufficient_data',
      reason: 'nenhuma tabela com linhas modificadas e linhas da tabela na mesma janela',
    });
  });
});
