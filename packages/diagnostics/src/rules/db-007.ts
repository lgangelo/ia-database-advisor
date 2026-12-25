import { baselineEvidence, median } from '../baseline';
import { defineRule } from '../engine';
import { combineByTime, formatDuration, isoUtc, slowIntervalMs } from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

const maxOf = (vs: number[]): number => Math.max(...vs);

// A pesquisa de limiares (D-18) não cobre DB-007: valores de convenção nossa (provisórios).
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás: a linha de base é a própria consulta nesse período.',
  },
  recentSamples: {
    value: 2,
    unit: 'count',
    provisional: true,
    description:
      'Últimas coletas da consulta comparadas com a linha de base (todas precisam piorar).',
  },
  minBaselineSamples: {
    value: 3,
    unit: 'count',
    provisional: true,
    description: 'Coletas anteriores mínimas para formar a linha de base (mediana).',
  },
  minSlowdownRatio: {
    value: 2,
    unit: 'ratio',
    provisional: true,
    description: 'Duração por execução recente ÷ linha de base para abrir o finding (MEDIUM).',
  },
  highSlowdownRatio: {
    value: 5,
    unit: 'ratio',
    provisional: true,
    description: 'Razão que eleva a severidade para HIGH.',
  },
  minDeltaMs: {
    value: 50,
    unit: 'ms',
    provisional: true,
    description: 'Piora mínima por execução, em ms (consulta de 1 ms que vai a 3 ms não importa).',
  },
  minExecutions: {
    value: 10,
    unit: 'count',
    provisional: true,
    description: 'Execuções mínimas em cada coleta recente (consulta rara não conta).',
  },
  minTotalDelayMs: {
    value: 10_000,
    unit: 'ms',
    provisional: false,
    description:
      'Tempo total a mais nas coletas recentes (piora × execuções): abaixo disso ninguém percebe. É o ganho mínimo da correção automática de planos da Microsoft.',
  },
  minHistorySamples: {
    value: 2,
    unit: 'count',
    provisional: true,
    description: 'Coletas mínimas da consulta numa janela comparável do histórico para ela contar.',
  },
  maxRecentAgeMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'A última coleta da consulta precisa ser deste período: consulta que saiu do top 20 não é avaliada.',
  },
} as const;

const ms = (v: number): string =>
  v >= 1000 ? formatDuration(v) : `${(Math.round(v * 10) / 10).toString().replace('.', ',')} ms`;
const times = (r: number): string => `${(Math.round(r * 10) / 10).toString().replace('.', ',')}×`;

type Queries = Map<string, Series[]>;
function group(list: readonly Series[]): Queries {
  const out: Queries = new Map();
  for (const s of list) {
    const q = s.labels.query_id;
    if (!q) continue;
    const key = `${s.labels.database ?? '(instância)'}\u0000${q}`;
    out.set(key, [...(out.get(key) ?? []), s]);
  }
  return out;
}

/** Linha de base (mediana das coletas anteriores) e as recentes de uma métrica por execução. */
function compare(points: readonly Point[], recentN: number, recentTimes: readonly number[]) {
  const recent = points.filter((p) => recentTimes.includes(p.t));
  const base = points.filter((p) => p.t < recentTimes[0]!);
  if (recent.length !== recentN || base.length === 0) return null;
  const baseline = median(base.map((p) => p.v));
  const now = Math.min(...recent.map((p) => p.v));
  return { baseline, now, ratio: baseline > 0 ? now / baseline : null };
}

/**
 * DB-007 — Regressão SQL (PRODUCT §10.2). Por consulta (`query_id`: `query_hash`, `queryid` ou SQL_ID do Oracle, v3;
 * nunca o texto), compara a duração média por execução (`db_statement_duration_ms`) das últimas
 * `recentSamples` coletas com a mediana das coletas anteriores da janela. Finding quando todas
 * as recentes ficam ≥ `minSlowdownRatio` × a linha de base, pioram pelo menos `minDeltaMs` e têm
 * `minExecutions` execuções; HIGH a partir de `highSlowdownRatio`. Leituras lógicas e CPU por
 * execução entram na evidência: se subiram junto, a causa provável é mudança de plano.
 * O agente envia, por banco, só as 20 consultas de maior tempo em cada intervalo (T-101).
 * Linha de base histórica (v2, E11-12): a duração habitual da consulta na mesma hora das
 * semanas (ou dias) anteriores. A comparação usa a maior entre ela e a mediana da janela:
 * consulta que sempre fica lenta nesse horário não vira regressão. Com histórico, a consulta
 * é avaliada mesmo sem `minBaselineSamples` coletas anteriores na janela.
 */
export const db007 = defineRule({
  id: 'DB-007',
  version: 5,
  // Ciclo lento: 3 coletas normais antes de resolver (T-126).
  resolveAfter: { ms: 15 * 60_000, cycle: 'slow' },
  title: 'Regressão SQL',
  dimension: 'performance',
  engines: ['sqlserver', 'postgresql', 'oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'db_statement_duration_ms',
    'db_statement_executions',
    'db_statement_logical_reads',
    'db_statement_cpu_ms',
  ],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'A consulta {query} do banco {database} ficou {ratio} mais lenta: {now} por execução nas últimas {recent} coletas, contra {baseline} {basis} ({executions} execuções na última coleta){cause}.',
  recommendationTemplate:
    'Compare o plano de execução atual da consulta {query} com o anterior (SQL Server: Query Store ou sys.dm_exec_query_stats; PostgreSQL: EXPLAIN com os parâmetros usuais). Causas comuns: mudança de plano por estatísticas desatualizadas (DB-009) ou parâmetro atípico, índice removido e crescimento de dados.',
  baseline: {
    spanMs: 60 * 60_000,
    metrics: ['db_statement_duration_ms'],
    summarize(view): Record<string, number> {
      const out: Record<string, number> = {};
      for (const [key, list] of group(view.series('db_statement_duration_ms'))) {
        const points = combineByTime(list, maxOf);
        if (points.length < view.params.minHistorySamples!) continue;
        out[key.replace('\u0000', ':')] = median(points.map((p) => p.v));
      }
      return out;
    },
  },
  evaluate(ctx): RuleEvaluation {
    const durations = group(ctx.series('db_statement_duration_ms'));
    if (durations.size === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de db_statement_duration_ms na janela',
      };
    }
    const executions = group(ctx.series('db_statement_executions'));
    const reads = group(ctx.series('db_statement_logical_reads'));
    const cpu = group(ctx.series('db_statement_cpu_ms'));
    const n = ctx.params.recentSamples;
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const [key, list] of [...durations].sort((a, b) => a[0].localeCompare(b[0]))) {
      const [database, query] = key.split('\u0000') as [string, string];
      const points = combineByTime(list, maxOf);
      const last = points[points.length - 1];
      // Ciclo lento acima de 5 min (T-110): 3 intervalos lentos, se for maior que o parâmetro.
      const maxAgeMs = Math.max(
        ctx.params.maxRecentAgeMs,
        3 * slowIntervalMs(ctx.expectedCollectors),
      );
      if (!last || last.t < ctx.windowEnd - maxAgeMs) continue;
      const history = ctx.baseline(`${database}:${query}`);
      const before = points.slice(0, -n);
      const inWindow =
        points.length >= n && before.length >= ctx.params.minBaselineSamples
          ? median(before.map((p) => p.v))
          : null;
      if (points.length < n || (inWindow === null && !history.available)) continue;
      measured++;
      const recentTimes = points.slice(-n).map((p) => p.t);
      const usual = history.available ? history.value : null;
      const fromHistory = usual !== null && (inWindow === null || usual > inWindow);
      const baseline = fromHistory ? usual : inWindow!;
      const now = Math.min(...points.slice(-n).map((p) => p.v));
      if (!(baseline > 0)) continue;
      const d = { baseline, now, ratio: now / baseline };
      const basis = !fromHistory
        ? 'antes'
        : history.available && history.kind === 'weekly'
          ? 'no mesmo horário das semanas anteriores'
          : 'no mesmo horário dos dias anteriores';
      const execs = combineByTime(executions.get(key) ?? [], maxOf).filter((p) =>
        recentTimes.includes(p.t),
      );
      const fewExecutions = execs.length !== n || execs.some((p) => p.v < ctx.params.minExecutions);
      const totalDelayMs = points
        .slice(-n)
        .reduce((a, p) => a + (p.v - baseline) * (execs.find((e) => e.t === p.t)?.v ?? 0), 0);
      if (
        fewExecutions ||
        d.ratio < ctx.params.minSlowdownRatio ||
        d.now - d.baseline < ctx.params.minDeltaMs ||
        totalDelayMs < ctx.params.minTotalDelayMs
      ) {
        cleared.push({
          subject: `${database}:${query}`,
          reason: `consulta ${query} sem regressão relevante nas últimas ${n} coletas`,
        });
        continue;
      }
      const r = compare(combineByTime(reads.get(key) ?? [], maxOf), n, recentTimes);
      const c = compare(combineByTime(cpu.get(key) ?? [], maxOf), n, recentTimes);
      const grew = (x: typeof r) =>
        x !== null && x.ratio !== null && x.ratio >= ctx.params.minSlowdownRatio;
      const cause = grew(r)
        ? `; as leituras lógicas por execução subiram ${times(r!.ratio!)}, sinal de mudança de plano`
        : grew(c)
          ? `; a CPU por execução subiu ${times(c!.ratio!)}`
          : '';
      findings.push({
        subject: `${database}:${query}`,
        severity: d.ratio >= ctx.params.highSlowdownRatio ? 'HIGH' : 'MEDIUM',
        vars: {
          query,
          database,
          ratio: times(d.ratio),
          now: ms(d.now),
          baseline: ms(d.baseline),
          basis,
          recent: n,
          executions: execs[execs.length - 1]!.v,
          cause,
        },
        evidence: [
          {
            kind: 'series',
            description: 'Duração média por execução da consulta em cada coleta da janela.',
            metric: 'db_statement_duration_ms',
            labels: { database, query_id: query },
            points,
            values: {
              baselineMs: d.baseline,
              windowMedianMs: inWindow,
              recentMs: d.now,
              ratio: d.ratio,
              totalDelayMs: Math.round(totalDelayMs),
              recentFrom: isoUtc(recentTimes[0]!),
              baselineSamples: before.length,
            },
          },
          {
            kind: 'series',
            description: 'Leituras lógicas e CPU por execução: linha de base × recente.',
            labels: { database, query_id: query },
            values: {
              logicalReadsBaseline: r?.baseline ?? null,
              logicalReadsRecent: r?.now ?? null,
              cpuMsBaseline: c?.baseline ?? null,
              cpuMsRecent: c?.now ?? null,
              executionsLast: execs[execs.length - 1]!.v,
            },
          },
          {
            kind: 'threshold',
            description: 'Limiares aplicados.',
            values: {
              recentSamples: n,
              minBaselineSamples: ctx.params.minBaselineSamples,
              minSlowdownRatio: ctx.params.minSlowdownRatio,
              highSlowdownRatio: ctx.params.highSlowdownRatio,
              minDeltaMs: ctx.params.minDeltaMs,
              minExecutions: ctx.params.minExecutions,
              minTotalDelayMs: ctx.params.minTotalDelayMs,
            },
          },
          baselineEvidence(history, d.baseline, inWindow, {
            unit: 'ms por execução',
            usedHistory: fromHistory,
          }),
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma consulta atual com coletas suficientes para formar a linha de base',
      };
    }
    return { status: 'ok', reason: `${measured} consulta(s) sem regressão na janela` };
  },
});
