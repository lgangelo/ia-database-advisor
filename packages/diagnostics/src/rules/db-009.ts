import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatDuration,
  formatPercent,
  isoUtc,
  runs,
} from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

const maxOf = (vs: number[]): number => Math.max(...vs);

// Referência: o autoanalyze do PostgreSQL dispara com 50 + 10% das linhas modificadas
// (autovacuum_analyze_threshold e autovacuum_analyze_scale_factor, padrões da documentação).
// Os limiares abaixo são convenção nossa sobre essa referência (provisórios).
const params = {
  windowMs: {
    value: 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minModifiedRatio: {
    value: 0.2,
    unit: 'ratio',
    provisional: true,
    description:
      'Linhas modificadas desde a última atualização ÷ linhas da tabela (2 × o gatilho padrão do autoanalyze).',
  },
  minModifiedRows: {
    value: 10_000,
    unit: 'count',
    provisional: false,
    description: 'Linhas modificadas mínimas (tabela pequena não conta).',
  },
  minPersistMs: {
    value: 30 * 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'Tempo mínimo com a tabela acima dos limiares (uma carga grande que o autoanalyze logo resolve não conta).',
  },
  highModifiedRatio: {
    value: 1,
    unit: 'ratio',
    provisional: true,
    description: 'Modificadas ÷ linhas a partir do qual a severidade sobe para MEDIUM.',
  },
} as const;

interface StaleTable {
  readonly table: string;
  readonly modified: number;
  readonly live: number;
  readonly ratio: number;
  readonly ageMs: number | null;
  readonly sinceMs: number;
  readonly points: readonly Point[];
}

function byTable(list: readonly Series[]): Map<string, Map<string, Series[]>> {
  const out = new Map<string, Map<string, Series[]>>();
  for (const s of list) {
    const db = s.labels.database ?? '(instância)';
    const table = s.labels.table;
    if (!table) continue;
    const tables = out.get(db) ?? new Map<string, Series[]>();
    tables.set(table, [...(tables.get(table) ?? []), s]);
    out.set(db, tables);
  }
  return out;
}

/**
 * DB-009 — Estatísticas potencialmente desatualizadas (PRODUCT §10.2). Por tabela: linhas
 * modificadas desde a última atualização das estatísticas (`db_table_stats_modified_rows`)
 * ÷ linhas da tabela (`db_table_live_rows`). A tabela conta quando passa de
 * `minModifiedRatio` e de `minModifiedRows` por pelo menos `minPersistMs` até a última
 * coleta. Um finding por banco, com as tabelas. Só PostgreSQL (o SQL Server aguarda a
 * permissão de metadados); o agente envia as 20 tabelas mais modificadas do banco da conexão.
 */
export const db009 = defineRule({
  id: 'DB-009',
  version: 2,
  // Ciclo lento: 3 coletas normais antes de resolver (T-126).
  resolveAfter: { ms: 15 * 60_000, cycle: 'slow' },
  title: 'Estatísticas potencialmente desatualizadas',
  dimension: 'performance',
  engines: ['postgresql'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_table_stats_modified_rows', 'db_table_live_rows', 'db_table_stats_age_ms'],
  params,
  defaultSeverity: 'LOW',
  severityProvisional: true,
  findingTemplate:
    'No banco {database}, {count} tabela(s) tiveram mais linhas modificadas do que o otimizador conhece desde a última atualização de estatísticas: {tables}.',
  recommendationTemplate:
    'Rode ANALYZE nas tabelas citadas e confira se o autovacuum está ligado e acompanhando a carga (autovacuum_analyze_scale_factor por tabela, para tabelas grandes ou muito alteradas). Estatísticas velhas levam o otimizador a escolher planos ruins.',
  evaluate(ctx): RuleEvaluation {
    const modified = byTable(ctx.series('db_table_stats_modified_rows'));
    const live = byTable(ctx.series('db_table_live_rows'));
    const age = byTable(ctx.series('db_table_stats_age_ms'));
    if (modified.size === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de db_table_stats_modified_rows na janela',
      };
    }
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const [database, tables] of [...modified].sort((a, b) => a[0].localeCompare(b[0]))) {
      const stale: StaleTable[] = [];
      const measuredBefore = measured;
      for (const [table, list] of tables) {
        const mod = combineByTime(list, maxOf);
        const rows = combineByTime(live.get(database)?.get(table) ?? [], maxOf);
        if (!rows.length) continue;
        measured++;
        const rowsAt = new Map(rows.map((p) => [p.t, p.v]));
        // Razão em cada coleta com as duas métricas.
        const ratio: Point[] = mod.flatMap((p) => {
          const n = rowsAt.get(p.t);
          return n === undefined ? [] : [{ t: p.t, v: p.v / Math.max(n, 1) }];
        });
        const modAt = new Map(mod.map((p) => [p.t, p.v]));
        const maxGapMs = effectiveMaxGapMs(15 * 60_000, collectionIntervalMs([], ratio));
        const last = ratio[ratio.length - 1];
        if (!last) continue;
        const run = runs(
          ratio,
          (p) =>
            p.v >= ctx.params.minModifiedRatio && modAt.get(p.t)! >= ctx.params.minModifiedRows,
          maxGapMs,
        ).find((r) => r.end === last.t);
        if (!run || run.durationMs < ctx.params.minPersistMs) continue;
        const ages = combineByTime(age.get(database)?.get(table) ?? [], maxOf);
        const lastAge = ages.find((p) => p.t === last.t);
        stale.push({
          table,
          modified: modAt.get(last.t)!,
          live: rowsAt.get(last.t)!,
          ratio: last.v,
          ageMs: lastAge ? lastAge.v : null,
          sinceMs: run.durationMs,
          points: run.points,
        });
      }
      if (!stale.length) {
        if (measured > measuredBefore) {
          cleared.push({
            subject: database,
            reason: `${measured - measuredBefore} tabela(s) de ${database} com estatísticas em dia`,
          });
        }
        continue;
      }
      stale.sort((a, b) => b.ratio - a.ratio);
      const describe = (s: StaleTable) =>
        `${s.table} (${formatPercent(s.ratio)} modificadas, ${
          s.ageMs === null ? 'nunca analisada' : `última atualização há ${formatDuration(s.ageMs)}`
        })`;
      findings.push({
        subject: database,
        severity: stale.some((s) => s.ratio >= ctx.params.highModifiedRatio) ? 'MEDIUM' : 'LOW',
        vars: {
          database,
          count: stale.length,
          tables: stale.slice(0, 5).map(describe).join('; ') + (stale.length > 5 ? '; …' : ''),
        },
        evidence: [
          {
            kind: 'series',
            description:
              'Modificadas ÷ linhas, na última coleta, de cada tabela acima dos limiares.',
            metric: 'db_table_stats_modified_rows',
            labels: { database },
            values: Object.fromEntries(
              stale.map((s) => [s.table, Math.round(s.ratio * 1000) / 1000]),
            ),
          },
          {
            kind: 'series',
            description:
              'Linhas modificadas, linhas da tabela e idade das estatísticas na última coleta.',
            metric: 'db_table_stats_age_ms',
            labels: { database },
            values: Object.fromEntries(
              stale.map((s) => [
                s.table,
                `${s.modified} de ${s.live} linhas; ${s.ageMs === null ? 'nunca analisada' : `${Math.round(s.ageMs / 60_000)} min`}; acima do limiar há ${formatDuration(s.sinceMs)}`,
              ]),
            ),
          },
          {
            kind: 'threshold',
            description: 'Limiares aplicados.',
            values: {
              minModifiedRatio: ctx.params.minModifiedRatio,
              minModifiedRows: ctx.params.minModifiedRows,
              minPersistMs: ctx.params.minPersistMs,
              highModifiedRatio: ctx.params.highModifiedRatio,
              lastSampleAt: isoUtc(stale[0]!.points[stale[0]!.points.length - 1]!.t),
            },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma tabela com linhas modificadas e linhas da tabela na mesma janela',
      };
    }
    return { status: 'ok', reason: `${measured} tabela(s) com estatísticas em dia` };
  },
});
