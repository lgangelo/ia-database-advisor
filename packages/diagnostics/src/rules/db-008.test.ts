import { describe, expect, it } from 'vitest';
import { END, MIN, input, series } from '../__fixtures__/builder';
import { aggregateBaseline, comparableWindows, summarizeWindow } from '../baseline';
import { evaluate, resolveParams } from '../engine';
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

  describe('índice sem uso (PostgreSQL)', () => {
    const DAY = 24 * 60 * MIN;
    const subject = 'erp:indices-sem-uso';
    /** Avalia com o histórico lido pelo caminho real: janelas comparáveis e summarize da regra. */
    const unused = (days: Record<number, number>, now = 2, open = false, error?: string) => {
      const windows = comparableWindows(END, 60 * MIN);
      const summaries = windows.map((w) => {
        const back = w.back * (w.kind === 'weekly' ? 7 : 1);
        const v = days[back];
        const list =
          v === undefined
            ? []
            : [
                series(
                  'db_table_unused_indexes',
                  Array.from({ length: 6 }, () => v),
                  {
                    ...lbl('public.log'),
                    end: END - back * DAY,
                  },
                ),
              ];
        return summarizeWindow(db008.baseline!, w, list, resolveParams(db008));
      });
      const history = aggregateBaseline(END, summaries);
      return evaluate(
        input({
          instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
          series: [gauge('db_table_unused_indexes', 'public.log', now)],
        }),
        SET,
        {
          baselines: { 'DB-008': error ? { ...history, history: {}, error } : history },
          openFindings: open ? [{ ruleId: 'DB-008', subject }] : [],
        },
      ).results[0]!;
    };
    const week = { 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2, 7: 2 };

    it('positivo: 7 dias sem uso → INFO em finding separado', () => {
      const r = unused(week);
      expect(r.findings[0]).toMatchObject({ severity: 'INFO', subject });
      expect(r.findings[0]?.summary).toBe(
        'No banco erp, 2 índice(s) comum(ns) sem nenhum uso há 7 dias ou mais, em 1 tabela(s): public.log (2).',
      );
    });

    it('negativo: índice novo, sem histórico ou com só 6 dias', () => {
      expect(run('postgresql', [gauge('db_table_unused_indexes', 'public.log', 2)]).status).toBe(
        'ok',
      );
      expect(unused({}).status).toBe('ok');
      expect(unused({ 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2 }).status).toBe('ok');
    });

    it('conta só o que ficou parado o período todo', () => {
      // Um segundo índice criado há 2 dias não entra; índice usado no meio do caminho também não.
      expect(unused({ ...week, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1 }).findings[0]?.summary).toContain(
        'public.log (1)',
      );
      expect(unused({ ...week, 4: 0 }).status).toBe('ok');
      expect(unused(week, 0).status).toBe('ok');
    });

    it('sem coleta há 7 dias: usa a semana anterior', () => {
      expect(unused({ 1: 2, 14: 2 }).status).toBe('triggered');
    });

    it('achado aberto não oscila com uma hora sem coleta nem com falha ao ler o histórico', () => {
      const six = { 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2 };
      expect(unused(six, 2, true).status).toBe('triggered');
      expect(unused(week, 2, true, 'falha').status).toBe('triggered');
      expect(unused(week, 2, false, 'falha').status).toBe('ok');
      // Aberto pela versão anterior, sem histórico que sustente: fecha.
      expect(unused({ 1: 2 }, 2, true).status).toBe('ok');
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

  it('índice faltando num banco não segura o aviso de índice sem uso já resolvido', () => {
    const r = run('postgresql', [
      ...pgScans('public.pedidos'),
      gauge('db_table_unused_indexes', 'public.log', 0),
    ]);
    expect(r).toMatchObject({
      status: 'triggered',
      cleared: [{ subject: 'erp:indices-sem-uso' }],
    });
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
