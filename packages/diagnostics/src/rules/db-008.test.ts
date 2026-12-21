import { describe, expect, it } from 'vitest';
import { MIN, input, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db008 } from './db-008';

const SET = { version: 1, rules: [db008] };
const step = { stepMs: 5 * MIN };
const lbl = (table: string) => ({ labels: { database: 'erp', table }, ...step });
/** Contador que sobe `per` a cada coleta, 13 coletas (1 h). */
const counter = (metric: Parameters<typeof series>[0], table: string, per: number, n = 13) =>
  series(
    metric,
    Array.from({ length: n }, (_, i) => 1_000 + per * i),
    lbl(table),
  );
const gauge = (metric: Parameters<typeof series>[0], table: string, v: number) =>
  series(
    metric,
    Array.from({ length: 13 }, () => v),
    lbl(table),
  );

type Engine = 'postgresql' | 'sqlserver';
function run(engine: Engine, list: Parameters<typeof input>[0]['series']) {
  return evaluate(
    input({ instance: { instanceId: 'inst-1', engine, capabilities: [] }, series: list }),
    SET,
  ).results[0]!;
}
// 10 varreduras por coleta (120 na hora), 500 mil linhas cada.
const pgScans = (table: string, scansPer = 10, rowsPerScan = 500_000, idxPer = 2) => [
  counter('db_table_seq_scans_total', table, scansPer),
  counter('db_table_seq_rows_read_total', table, scansPer * rowsPerScan),
  counter('db_table_index_scans_total', table, idxPer),
];

describe('DB-008 — possível problema de índice', () => {
  it('positivo (PostgreSQL): varreduras grandes e frequentes → LOW', () => {
    const r = run('postgresql', pgScans('public.pedidos'));
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f).toMatchObject({
      severity: 'LOW',
      dimension: 'performance',
      dedupKey: 'DB-008:inst-1:erp',
    });
    expect(f.summary).toBe(
      'No banco erp, 1 tabela(s) com acesso que sugere índice faltando na última hora: public.pedidos (120 varreduras completas, 500000 linhas cada, 83,3% dos acessos).',
    );
  });

  it('positivo (SQL Server): índice sugerido com ganho alto e uso real → MEDIUM', () => {
    const r = run('sqlserver', [
      counter('db_table_missing_index_uses_total', 'dbo.Pedidos', 50),
      gauge('db_table_missing_index_impact_ratio', 'dbo.Pedidos', 0.9),
    ]);
    expect(r.findings[0]?.severity).toBe('MEDIUM');
    expect(r.findings[0]?.summary).toContain('600 usos possíveis, ganho estimado de 90,0%');
  });

  it('positivo (PostgreSQL): índices sem uso viram INFO em finding separado', () => {
    const r = run('postgresql', [gauge('db_table_unused_indexes', 'public.log', 2)]);
    expect(r.findings[0]).toMatchObject({
      severity: 'INFO',
      subject: 'erp:indices-sem-uso',
    });
  });

  it('negativo: tabela pequena, acesso por índice ou sugestão sem uso na janela', () => {
    expect(run('postgresql', pgScans('public.uf', 10, 27)).status).toBe('ok');
    expect(run('postgresql', pgScans('public.a', 10, 500_000, 50)).status).toBe('ok');
    // Sugestão antiga: o contador não subiu na janela.
    expect(
      run('sqlserver', [
        counter('db_table_missing_index_uses_total', 'dbo.A', 0),
        gauge('db_table_missing_index_impact_ratio', 'dbo.A', 0.95),
      ]),
    ).toMatchObject({ status: 'ok', reason: '1 tabela(s) sem sinal de problema de índice' });
  });

  it('borda: exatamente 60 varreduras, 10 mil linhas e 50% disparam; abaixo, não', () => {
    expect(run('postgresql', pgScans('public.a', 5, 10_000, 5)).status).toBe('triggered');
    expect(run('postgresql', pgScans('public.a', 5, 9_999, 5)).status).toBe('ok');
    expect(run('postgresql', pgScans('public.a', 5, 10_000, 6)).status).toBe('ok');
    // 100 usos possíveis exatos e ganho de 50% exato disparam (LOW).
    const ss = run('sqlserver', [
      series('db_table_missing_index_uses_total', [0, 100], lbl('dbo.A')),
      gauge('db_table_missing_index_impact_ratio', 'dbo.A', 0.5),
    ]);
    expect(ss.findings[0]?.severity).toBe('LOW');
  });

  it('reset das estatísticas conta o valor novo, sem aumento negativo', () => {
    const reset = series('db_table_seq_scans_total', [900, 950, 10, 60, 120], lbl('public.a'));
    const read = series('db_table_seq_rows_read_total', [0, 1e6, 2e6, 3e6, 4e6], lbl('public.a'));
    const r = run('postgresql', [reset, read]);
    // 50 + 10 + 50 + 60 = 170 varreduras, 4 milhões de linhas: ~23,5 mil por varredura.
    expect(r.findings[0]?.summary).toContain('170 varreduras completas');
  });

  it('dados ausentes: sem métricas ou uma amostra só → insufficient_data; Oracle não se aplica', () => {
    expect(run('postgresql', []).status).toBe('insufficient_data');
    expect(
      run('postgresql', [
        series('db_table_seq_scans_total', [5], lbl('public.a')),
        series('db_table_seq_rows_read_total', [5], lbl('public.a')),
      ]).status,
    ).toBe('insufficient_data');
    const oracle = evaluate(
      input({ instance: { instanceId: 'i', engine: 'oracle', capabilities: [] }, series: [] }),
      SET,
    ).results[0]!;
    expect(oracle.status).toBe('not_applicable');
  });
});
