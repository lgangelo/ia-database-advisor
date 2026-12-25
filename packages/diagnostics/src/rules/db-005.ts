import { ENGINES } from '@advisor/contracts';
import { baselineEvidence, baselineThreshold } from '../baseline';
import { defineRule } from '../engine';
import { combineByTime, formatBytes, formatDuration, formatPercent, isoUtc } from '../series';
import type { ClearedSubject, FindingDraft, RuleEvaluation, Series } from '../types';

const GIB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60_000;
const maxOf = (vs: number[]): number => Math.max(...vs);

// A pesquisa de limiares (D-18) não cobre DB-005: todos os valores são convenção nossa.
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minCoverageMs: {
    value: 3 * 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'Tempo mínimo entre a primeira e a última amostra de tamanho do banco para medir o crescimento.',
  },
  minGrowthBytes: {
    value: GIB,
    unit: 'bytes',
    provisional: true,
    description: 'Crescimento mínimo, em bytes, no período medido (evita alarme em banco pequeno).',
  },
  minGrowthRatio: {
    value: 0.1,
    unit: 'ratio',
    provisional: true,
    description: 'Crescimento mínimo em relação ao tamanho no início do período (LOW).',
  },
  highGrowthRatio: {
    value: 0.5,
    unit: 'ratio',
    provisional: true,
    description: 'Crescimento em relação ao tamanho inicial que eleva a severidade para MEDIUM.',
  },
  baselineFactor: {
    value: 1.5,
    unit: 'ratio',
    provisional: true,
    description:
      'Com linha de base histórica, o crescimento mínimo em bytes sobe para este fator × o crescimento habitual das mesmas 6 h.',
  },
  maxBaselineRaise: {
    value: 4,
    unit: 'ratio',
    provisional: true,
    description: 'A linha de base sobe o crescimento mínimo no máximo até este múltiplo do fixo.',
  },
} as const;

/** Por banco: primeira e última amostra de tamanho (a maior entre séries repetidas). */
function sizesByDatabase(series: readonly Series[]) {
  const byDatabase = new Map<string, Series[]>();
  for (const s of series) {
    const db = s.labels.database ?? '(instância)';
    byDatabase.set(db, [...(byDatabase.get(db) ?? []), s]);
  }
  return [...byDatabase]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([database, list]) => ({ database, points: combineByTime(list, maxOf) }));
}

/**
 * DB-005 — Crescimento acelerado (PRODUCT §10.2). Por banco (label `database`), compara a
 * última e a primeira amostra de `db_database_size_bytes` na janela. Finding quando o banco
 * cresceu pelo menos `minGrowthBytes` e `minGrowthRatio` do tamanho inicial; HIGH a partir
 * de `highGrowthRatio`. Banco com menos de `minCoverageMs` de amostras não é medido.
 * Linha de base (v2, E11-12): banco que cresce sempre nessas horas (carga semanal, por
 * exemplo) tem o mínimo em bytes elevado para `baselineFactor` × o crescimento habitual das
 * mesmas 6 h, até `maxBaselineRaise` × o fixo. A razão mínima continua fixa.
 */
export const db005 = defineRule({
  id: 'DB-005',
  version: 3,
  // Ciclo lento: 3 coletas normais antes de resolver (T-126).
  resolveAfter: { ms: 15 * 60_000, cycle: 'slow' },
  title: 'Crescimento acelerado',
  dimension: 'capacidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_database_size_bytes'],
  params,
  defaultSeverity: 'LOW',
  severityProvisional: true,
  findingTemplate:
    'O banco {database} cresceu {growth} ({ratio}) em {span}, de {sizeFrom} para {sizeTo}; nesse ritmo, {perDay} por dia.',
  recommendationTemplate:
    'Verifique o que está crescendo no banco {database} (tabelas, índices ou log de transações) e se o espaço em disco comporta esse ritmo. Crescimento repentino costuma vir de carga em lote, log sem backup ou rotina de limpeza parada.',
  baseline: {
    spanMs: 6 * 60 * 60_000,
    metrics: ['db_database_size_bytes'],
    summarize(view): Record<string, number> {
      const out: Record<string, number> = {};
      for (const { database, points } of sizesByDatabase(view.series('db_database_size_bytes'))) {
        const first = points[0];
        const last = points[points.length - 1];
        if (!first || !last || last.t - first.t < view.params.minCoverageMs!) continue;
        out[database] = Math.max(last.v - first.v, 0);
      }
      return out;
    },
  },
  evaluate(ctx): RuleEvaluation {
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const { database, points } of sizesByDatabase(ctx.series('db_database_size_bytes'))) {
      const first = points[0];
      const last = points[points.length - 1];
      if (!first || !last || last.t - first.t < ctx.params.minCoverageMs) continue;
      measured++;
      const growth = last.v - first.v;
      const ratio = first.v > 0 ? growth / first.v : Number.POSITIVE_INFINITY;
      const history = ctx.baseline(database);
      const minBytes = baselineThreshold(
        ctx.params.minGrowthBytes,
        history.available ? history.value : null,
        ctx.params.baselineFactor,
        ctx.params.maxBaselineRaise,
      );
      if (growth < minBytes || ratio < ctx.params.minGrowthRatio) {
        cleared.push({
          subject: database,
          reason: `${database} sem crescimento acelerado na janela (${formatBytes(Math.max(growth, 0))})`,
        });
        continue;
      }
      const spanMs = last.t - first.t;
      const perDay = (growth / spanMs) * DAY_MS;
      findings.push({
        subject: database,
        severity: ratio >= ctx.params.highGrowthRatio ? 'MEDIUM' : 'LOW',
        vars: {
          database,
          growth: formatBytes(growth),
          ratio: Number.isFinite(ratio) ? formatPercent(ratio) : 'a partir de zero',
          span: formatDuration(spanMs),
          sizeFrom: formatBytes(first.v),
          sizeTo: formatBytes(last.v),
          perDay: formatBytes(Math.round(perDay)),
        },
        evidence: [
          {
            kind: 'series',
            description: 'Tamanho do banco (dados + log) em cada coleta da janela.',
            metric: 'db_database_size_bytes',
            labels: { database },
            points,
            values: {
              from: isoUtc(first.t),
              to: isoUtc(last.t),
              sizeFromBytes: first.v,
              sizeToBytes: last.v,
              growthBytes: growth,
              growthRatio: Number.isFinite(ratio) ? ratio : null,
              bytesPerDay: Math.round(perDay),
            },
          },
          {
            kind: 'threshold',
            description: 'Limiares aplicados.',
            values: {
              minCoverageMs: ctx.params.minCoverageMs,
              minGrowthBytes: ctx.params.minGrowthBytes,
              minGrowthRatio: ctx.params.minGrowthRatio,
              highGrowthRatio: ctx.params.highGrowthRatio,
              effectiveMinGrowthBytes: minBytes,
            },
          },
          baselineEvidence(history, minBytes, ctx.params.minGrowthBytes, { unit: 'bytes em 6 h' }),
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return {
        status: 'insufficient_data',
        reason: `nenhum banco com ${formatDuration(ctx.params.minCoverageMs)} ou mais de amostras de tamanho na janela`,
      };
    }
    return { status: 'ok', reason: `${measured} banco(s) sem crescimento acelerado na janela` };
  },
});
