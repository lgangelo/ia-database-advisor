import { describe, expect, it } from 'vitest';
import { MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { DEFAULT_RULE_SET } from '.';
import type { RuleId } from '../types';

/** Uma regra com um assunto em problema e outro normal: o normal precisa sair em `cleared` (T-126). */
const run = (ruleId: RuleId, partial: Parameters<typeof input>[0]) => {
  const r = evaluate(input(partial), DEFAULT_RULE_SET).results.find((x) => x.ruleId === ruleId)!;
  if (r.status !== 'triggered') throw new Error(`${ruleId}: ${r.status}`);
  return {
    problem: r.findings.map((f) => f.subject),
    cleared: (r.cleared ?? []).map((c) => c.subject),
    hold: r.resolveAfterMs,
  };
};
const pg = { instanceId: 'inst-1', engine: 'postgresql' as const, capabilities: [] };

describe('cada assunto normal é declarado, mesmo com a regra disparada por outro', () => {
  it('DB-007: por consulta', () => {
    const q = (query_id: string, v: (number | null)[]) => {
      const o = { labels: { database: 'erp', query_id }, stepMs: 5 * MIN };
      return [
        series('db_statement_duration_ms', v, o),
        series('db_statement_executions', repeat(300, v.length), o),
      ];
    };
    const r = run('DB-007', {
      series: [...q('a', [...repeat(100, 6), 900, 900]), ...q('b', repeat(100, 8))],
    });
    expect(r).toEqual({ problem: ['erp:a'], cleared: ['erp:b'], hold: 15 * MIN });
  });

  it('DB-009: por banco', () => {
    const t = (database: string, modified: number) => {
      const o = { labels: { database, table: 'public.t' }, stepMs: 5 * MIN };
      return [
        series('db_table_stats_modified_rows', repeat(modified, 9), o),
        series('db_table_live_rows', repeat(1_000_000, 9), o),
      ];
    };
    const r = run('DB-009', { instance: pg, series: [...t('erp', 300_000), ...t('fiscal', 0)] });
    expect(r).toEqual({ problem: ['erp'], cleared: ['fiscal'], hold: 15 * MIN });
  });

  it('DB-010: por coletor', () => {
    const c = (collector: string, v: number) =>
      series('db_collector_up', repeat(v, 10), { labels: { collector }, stepMs: MIN });
    const r = run('DB-010', { instance: pg, series: [c('x.a', 0), c('x.b', 1)] });
    expect(r).toEqual({ problem: ['x.a'], cleared: ['x.b'], hold: 5 * MIN });
  });

  it('DB-012: por tablespace', () => {
    const t = (tablespace: string, v: number) =>
      series('db_tablespace_used_ratio', repeat(v, 4), {
        labels: { database: 'PDB1', tablespace, contents: 'permanent' },
        stepMs: 5 * MIN,
      });
    const r = run('DB-012', {
      instance: { ...pg, engine: 'oracle' },
      series: [t('CHEIA', 0.9), t('FOLGADA', 0.5)],
    });
    expect(r).toEqual({ problem: ['PDB1:CHEIA'], cleared: ['PDB1:FOLGADA'], hold: 15 * MIN });
  });
});
