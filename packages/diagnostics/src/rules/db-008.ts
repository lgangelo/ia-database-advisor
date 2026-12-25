import { defineRule } from '../engine';
import { combineByTime, counterSteps, formatPercent } from '../series';
import type {
  ClearedSubject,
  FindingDraft,
  HistoryPoint,
  RuleEvaluation,
  Series,
  Severity,
} from '../types';

const maxOf = (vs: number[]): number => Math.max(...vs);

// A pesquisa de limiares (D-18) não cobre DB-008: valores de convenção nossa (provisórios).
const params = {
  windowMs: {
    value: 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minUnusedDays: {
    value: 7,
    unit: 'count',
    provisional: false,
    description: 'PostgreSQL: dias sem nenhum uso para um índice ser apontado como sem uso.',
  },
  minSeqScans: {
    value: 60,
    unit: 'count',
    provisional: true,
    description:
      'PostgreSQL: varreduras sequenciais na tabela, na janela (cerca de uma por minuto).',
  },
  minRowsPerScan: {
    value: 10_000,
    unit: 'count',
    provisional: false,
    description: 'PostgreSQL: linhas lidas por varredura sequencial, em média, na janela.',
  },
  minSeqShare: {
    value: 0.5,
    unit: 'ratio',
    provisional: true,
    description:
      'PostgreSQL: varreduras sequenciais ÷ (sequenciais + buscas por índice) na janela.',
  },
  minMissingIndexUses: {
    value: 100,
    unit: 'count',
    provisional: false,
    description:
      'SQL Server: buscas e varreduras que usariam o índice sugerido, na janela (uso real, não acumulado desde o início).',
  },
  minImpactRatio: {
    value: 0.5,
    unit: 'ratio',
    provisional: true,
    description: 'SQL Server: ganho estimado pelo otimizador para o índice sugerido.',
  },
  highImpactRatio: {
    value: 0.8,
    unit: 'ratio',
    provisional: true,
    description: 'SQL Server: ganho estimado que eleva a severidade para MEDIUM.',
  },
} as const;

type Tables = Map<string, Map<string, Series[]>>;

function group(list: readonly Series[], into: Tables = new Map()): Tables {
  for (const s of list) {
    const table = s.labels.table;
    if (!table) continue;
    const db = s.labels.database ?? '(instância)';
    const tables = into.get(db) ?? new Map<string, Series[]>();
    tables.set(table, [...(tables.get(table) ?? []), s]);
    into.set(db, tables);
  }
  return into;
}

/** Quanto o contador subiu na janela (reset conta o valor novo); null com menos de 2 amostras. */
function increase(list: readonly Series[] | undefined): number | null {
  const points = combineByTime(list ?? [], maxOf);
  if (points.length < 2) return null;
  return counterSteps(points).reduce((a, s) => a + s.increase, 0);
}

const latest = (list: readonly Series[] | undefined): number | undefined => {
  const points = combineByTime(list ?? [], maxOf);
  return points[points.length - 1]?.v;
};

/** Assunto do histórico: um por tabela de cada banco. */
const unusedKey = (database: string, table: string) => `${database}/${table}`;

/**
 * Índices sem uso há `minDays` dias numa tabela. O contador do PostgreSQL é acumulado, então um
 * índice com zero usos no dia N continuou sem uso até lá; o menor número entre a janela de
 * `minDays` dias atrás e agora é o que com certeza ficou parado. Assim índice novo, tabela nova
 * e estatística zerada há pouco não contam. null = ainda não há histórico para afirmar.
 * Achado já aberto aceita um dia a menos: uma hora sem coleta há 7 dias não o fecha e reabre.
 */
function unusedFor(
  history: readonly HistoryPoint[],
  now: number,
  minDays: number,
  isOpen: boolean,
): number | null {
  const from = history.find((h) => h.daysBack >= (isOpen ? minDays - 1 : minDays));
  if (!from) return null;
  return Math.min(now, ...history.filter((h) => h.daysBack <= from.daysBack).map((h) => h.value));
}

const RANK: Record<Severity, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

interface Hit {
  readonly table: string;
  readonly severity: Severity;
  readonly text: string;
  readonly values: Readonly<Record<string, number>>;
}

/**
 * DB-008 — Possível problema de índice (PRODUCT §10.2). Por tabela, com o uso real na janela
 * (aumento dos contadores), nunca só porque há varredura (PRODUCT §10.5):
 * - PostgreSQL: varreduras sequenciais frequentes (`minSeqScans`), que leem muitas linhas cada
 *   (`minRowsPerScan`) e são a maior parte do acesso à tabela (`minSeqShare`) → LOW;
 *   índices comuns sem uso há `minUnusedDays` dias (`db_table_unused_indexes`) → INFO, em finding separado;
 * - SQL Server: índice sugerido pelo otimizador que teria sido usado na janela
 *   (`minMissingIndexUses`) com ganho estimado ≥ `minImpactRatio` → LOW; ≥ `highImpactRatio` → MEDIUM.
 * Um finding por banco (assunto = banco; índices sem uso: `banco:indices-sem-uso`).
 */
export const db008 = defineRule({
  id: 'DB-008',
  version: 3,
  // Ciclo lento: 3 coletas normais antes de resolver (T-126).
  resolveAfter: { ms: 15 * 60_000, cycle: 'slow' },
  title: 'Possível problema de índice',
  dimension: 'performance',
  engines: ['sqlserver', 'postgresql'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'db_table_seq_scans_total',
    'db_table_seq_rows_read_total',
    'db_table_index_scans_total',
    'db_table_unused_indexes',
    'db_table_missing_index_uses_total',
    'db_table_missing_index_impact_ratio',
  ],
  params,
  defaultSeverity: 'LOW',
  severityProvisional: true,
  findingTemplate: 'No banco {database}, {text}',
  recommendationTemplate:
    '{advice} Antes de criar ou remover um índice, confira a seletividade das colunas filtradas, o tamanho da tabela e o custo de escrita: índice só ajuda quando a consulta devolve uma parte pequena da tabela.',
  // Só o histórico dos índices sem uso (ctx.history); o resto da regra continua em limiar fixo.
  baseline: {
    spanMs: 60 * 60_000,
    metrics: ['db_table_unused_indexes'],
    summarize(view) {
      const out: Record<string, number> = {};
      for (const [database, tables] of group(view.series('db_table_unused_indexes')))
        for (const [table, list] of tables) {
          const points = combineByTime(list, maxOf);
          if (points.length) out[unusedKey(database, table)] = Math.min(...points.map((p) => p.v));
        }
      return out;
    },
  },
  evaluate(ctx): RuleEvaluation {
    const scans = group(ctx.series('db_table_seq_scans_total'));
    const rows = group(ctx.series('db_table_seq_rows_read_total'));
    const idx = group(ctx.series('db_table_index_scans_total'));
    const unused = group(ctx.series('db_table_unused_indexes'));
    const missingUses = group(ctx.series('db_table_missing_index_uses_total'));
    const impact = group(ctx.series('db_table_missing_index_impact_ratio'));
    const databases = new Set([...scans.keys(), ...unused.keys(), ...missingUses.keys()]);
    if (databases.size === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma métrica de varredura ou de índice sugerido na janela',
      };
    }

    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const database of [...databases].sort()) {
      const hits: Hit[] = [];
      const measuredBefore = measured;
      for (const [table, list] of scans.get(database) ?? []) {
        const seq = increase(list);
        const read = increase(rows.get(database)?.get(table));
        if (seq === null || read === null) continue;
        measured++;
        const byIndex = increase(idx.get(database)?.get(table)) ?? 0;
        const perScan = seq > 0 ? read / seq : 0;
        const share = seq + byIndex > 0 ? seq / (seq + byIndex) : 0;
        if (
          seq >= ctx.params.minSeqScans &&
          perScan >= ctx.params.minRowsPerScan &&
          share >= ctx.params.minSeqShare
        ) {
          hits.push({
            table,
            severity: 'LOW',
            text: `${table} (${seq} varreduras completas, ${Math.round(perScan)} linhas cada, ${formatPercent(share)} dos acessos)`,
            values: { seqScans: seq, rowsPerScan: Math.round(perScan), seqShare: share },
          });
        }
      }
      for (const [table, list] of missingUses.get(database) ?? []) {
        const uses = increase(list);
        const gain = latest(impact.get(database)?.get(table));
        if (uses === null || gain === undefined) continue;
        measured++;
        if (uses >= ctx.params.minMissingIndexUses && gain >= ctx.params.minImpactRatio) {
          hits.push({
            table,
            severity: gain >= ctx.params.highImpactRatio ? 'MEDIUM' : 'LOW',
            text: `${table} (índice sugerido pelo otimizador, ${uses} usos possíveis, ganho estimado de ${formatPercent(gain)})`,
            values: { missingIndexUses: uses, impactRatio: gain },
          });
        }
      }
      if (hits.length) {
        hits.sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.table.localeCompare(b.table));
        const severity = hits[0]!.severity;
        findings.push({
          subject: database,
          severity,
          vars: {
            database,
            text: `${hits.length} tabela(s) com acesso que sugere índice faltando na última hora: ${hits
              .slice(0, 5)
              .map((h) => h.text)
              .join('; ')}${hits.length > 5 ? '; …' : ''}.`,
            advice:
              'Veja os planos das consultas mais lentas nessas tabelas (DB-007 e o painel do banco) e quais colunas elas filtram.',
          },
          evidence: [
            {
              kind: 'series',
              description: 'Uso na janela, por tabela, que levou ao finding.',
              labels: { database },
              values: Object.fromEntries(
                hits.map((h) => [
                  h.table,
                  Object.entries(h.values)
                    .map(([k, v]) => `${k}=${Math.round(v * 1000) / 1000}`)
                    .join(' '),
                ]),
              ),
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                minSeqScans: ctx.params.minSeqScans,
                minRowsPerScan: ctx.params.minRowsPerScan,
                minSeqShare: ctx.params.minSeqShare,
                minMissingIndexUses: ctx.params.minMissingIndexUses,
                minImpactRatio: ctx.params.minImpactRatio,
                highImpactRatio: ctx.params.highImpactRatio,
              },
            },
          ],
        });
      }
      if (!hits.length && measured > measuredBefore) {
        cleared.push({
          subject: database,
          reason: `${measured - measuredBefore} tabela(s) de ${database} sem sinal de índice faltando`,
        });
      }
      const idleOpen = ctx.isOpen(`${database}:indices-sem-uso`);
      const idle = [...(unused.get(database) ?? [])]
        .map(([table, list]) => {
          const now = latest(list) ?? 0;
          const history = ctx.history(unusedKey(database, table));
          // Falha ao ler o histórico não abre nem fecha nada: o achado aberto fica como está.
          if (history === null) return [table, idleOpen ? now : 0] as const;
          return [table, unusedFor(history, now, ctx.params.minUnusedDays, idleOpen) ?? 0] as const;
        })
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (unused.has(database)) measured++;
      if (unused.has(database) && !idle.length) {
        cleared.push({
          subject: `${database}:indices-sem-uso`,
          reason: `nenhum índice de ${database} sem uso há ${ctx.params.minUnusedDays} dias ou mais`,
        });
      }
      if (idle.length) {
        findings.push({
          subject: `${database}:indices-sem-uso`,
          severity: 'INFO',
          vars: {
            database,
            text: `${idle.reduce((a, [, n]) => a + n, 0)} índice(s) comum(ns) sem nenhum uso há ${ctx.params.minUnusedDays} dias ou mais, em ${idle.length} tabela(s): ${idle
              .slice(0, 5)
              .map(([t, n]) => `${t} (${n})`)
              .join('; ')}${idle.length > 5 ? '; …' : ''}.`,
            advice:
              'Índice que nunca é usado só custa escrita e espaço. Antes de removê-lo, confirme que ele não serve a uma rotina rara (fechamento mensal ou anual, por exemplo) nem é usado numa réplica de leitura, que conta os usos à parte, e guarde o comando de criação.',
          },
          evidence: [
            {
              kind: 'series',
              description:
                'Índices comuns (nem únicos nem chave primária) com idx_scan = 0 durante todo o período, por tabela.',
              metric: 'db_table_unused_indexes',
              labels: { database },
              values: Object.fromEntries(idle),
            },
          ],
        });
      }
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return {
        status: 'insufficient_data',
        reason: 'menos de duas amostras por tabela das métricas de índice na janela',
      };
    }
    return { status: 'ok', reason: `${measured} tabela(s) sem sinal de problema de índice` };
  },
});
