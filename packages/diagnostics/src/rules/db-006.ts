import { baselineEvidence, baselineThreshold, quantile } from '../baseline';
import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  counterSteps,
  effectiveMaxGapMs,
  formatDuration,
  isoUtc,
  longestRun,
  peak,
  runs,
  sum,
} from '../series';
import type { Point, RuleEvaluation, Series } from '../types';

// A pesquisa de limiares (D-18) não cobre DB-006: valores de convenção nossa (provisórios),
// salvo a duração mínima, que segue o padrão de 5 min das regras de saturação.
const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minWaitingTasks: {
    value: 2,
    unit: 'count',
    provisional: true,
    description:
      'Tarefas esperando ao mesmo tempo, em média no intervalo (ms de espera ÷ ms do intervalo), para a coleta contar.',
  },
  highWaitingTasks: {
    value: 8,
    unit: 'count',
    provisional: true,
    description: 'Média de tarefas esperando que, sustentada por minDurationMs, eleva para HIGH.',
  },
  minDurationMs: {
    value: 5 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Tempo mínimo com espera acima do limiar para abrir o finding.',
  },
  baselineQuantile: {
    value: 0.95,
    unit: 'ratio',
    provisional: true,
    description:
      'Quantil das tarefas em espera em cada janela comparável (o nível habitual nos momentos mais carregados da hora).',
  },
  baselineFactor: {
    value: 1.5,
    unit: 'ratio',
    provisional: true,
    description:
      'Com linha de base histórica, o limiar sobe para este fator × o nível habitual (nunca abaixo do limiar fixo).',
  },
  maxBaselineRaise: {
    value: 4,
    unit: 'ratio',
    provisional: true,
    description:
      'A linha de base sobe o limiar no máximo até este múltiplo do limiar fixo (espera crônica alta não some).',
  },
  minBaselineSamples: {
    value: 10,
    unit: 'count',
    provisional: true,
    description: 'Intervalos de coleta mínimos numa janela comparável para ela contar.',
  },
  maxGapMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Buraco máximo entre amostras dentro do trecho (vale o maior entre este valor e 2 intervalos de coleta).',
  },
} as const;

const fmt = (v: number): string => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',');

/** Média de tarefas em espera por intervalo: aumento do contador (ms) ÷ duração (ms). */
function waitingTasks(points: readonly Point[]): Point[] {
  return counterSteps(points).map((s) => ({ t: s.t, v: s.increase / (s.t - s.from) }));
}

/** Tarefas em espera somadas das classes, por intervalo de coleta. */
function totalWaiting(series: readonly Series[]) {
  const byClass = series.map((s) => ({
    waitClass: s.labels.wait_class ?? 'other',
    rates: waitingTasks(s.points),
  }));
  const total = combineByTime(
    byClass.map((c) => ({ metric: 'db_wait_duration_ms', labels: {}, points: c.rates })),
    sum,
  );
  return { byClass, total };
}

/**
 * DB-006 — Waits elevados (PRODUCT §10.2). `db_wait_duration_ms` é contador por classe de
 * wait (o agente já tira as esperas ociosas). Em cada intervalo de coleta, o aumento somado
 * das classes ÷ a duração do intervalo dá quantas tarefas esperavam ao mesmo tempo, em média.
 * Finding quando essa média fica ≥ `minWaitingTasks` por `minDurationMs`; HIGH quando um
 * trecho ≥ `highWaitingTasks` dura `minDurationMs`. PostgreSQL: o agente estima o mesmo
 * contador por amostragem de `pg_stat_activity` (T-98). Oracle (v4): `V$SYSTEM_EVENT` sem a classe Idle, com as classes traduzidas (T-107).
 * Linha de base (v3, E11-12): com histórico da mesma hora, os dois limiares sobem para
 * `baselineFactor` × o nível habitual (quantil `baselineQuantile` de cada janela comparável),
 * com o fixo como piso e `maxBaselineRaise` × o fixo como teto.
 */
export const db006 = defineRule({
  id: 'DB-006',
  version: 4,
  title: 'Waits elevados',
  dimension: 'performance',
  engines: ['sqlserver', 'postgresql', 'oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_wait_duration_ms'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'Em média, {avg} tarefa(s) ficaram esperando ao mesmo tempo por {duration}, a partir de {from} (pico de {peak}); principais classes de espera: {top}.',
  recommendationTemplate:
    'Olhe a classe de espera dominante antes de agir: lock aponta para bloqueio entre transações; I/O de disco ou de log, para armazenamento; cpu e worker_thread, para falta de processador ou consultas caras; network_io costuma ser a aplicação lendo o resultado devagar. Compare com o período normal da instância antes de mudar configuração.',
  baseline: {
    spanMs: 60 * 60_000,
    metrics: ['db_wait_duration_ms'],
    summarize(view): Record<string, number> {
      const { total } = totalWaiting(view.series('db_wait_duration_ms'));
      if (total.length < view.params.minBaselineSamples!) return {};
      return {
        instance: quantile(
          total.map((p) => p.v),
          view.params.baselineQuantile!,
        ),
      };
    },
  },
  evaluate(ctx): RuleEvaluation {
    const series = ctx.series('db_wait_duration_ms');
    const { byClass, total } = totalWaiting(series);
    if (total.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'menos de duas amostras de db_wait_duration_ms na janela',
      };
    }
    const intervalMs = collectionIntervalMs(ctx.expectedCollectors, series[0]?.points ?? []);
    const maxGapMs = effectiveMaxGapMs(ctx.params.maxGapMs, intervalMs);
    const above = (n: number) =>
      runs(total, (p) => p.v >= n, maxGapMs).filter(
        (r) => r.durationMs >= ctx.params.minDurationMs,
      );
    const base = ctx.baseline('instance');
    const usual = base.available ? base.value : null;
    const limit = (fixed: number) =>
      baselineThreshold(fixed, usual, ctx.params.baselineFactor, ctx.params.maxBaselineRaise);
    const minThreshold = limit(ctx.params.minWaitingTasks);
    const highThreshold = Math.max(limit(ctx.params.highWaitingTasks), minThreshold);
    const high = longestRun(above(highThreshold));
    const worst = high
      ? above(minThreshold).find((r) => r.start <= high.start && r.end >= high.end)
      : longestRun(above(minThreshold));
    if (!worst) {
      return {
        status: 'ok',
        reason: `no máximo ${fmt(peak(total))} tarefa(s) esperando em média, sem espera alta sustentada${
          base.available ? ` (limiar ${fmt(minThreshold)} pela linha de base)` : ''
        }`,
      };
    }
    const inRun = (p: Point) => p.t >= worst.start && p.t <= worst.end;
    const avg = worst.points.reduce((a, p) => a + p.v, 0) / worst.points.length;
    const classes = new Map<string, number>();
    for (const c of byClass) {
      const v = c.rates.filter(inRun).reduce((a, p) => a + p.v, 0) / worst.points.length;
      classes.set(c.waitClass, (classes.get(c.waitClass) ?? 0) + v);
    }
    const ranked = [...classes].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const top = ranked
      .slice(0, 3)
      .map(([c, v]) => `${c} (${Math.round((v / avg) * 100)}%)`)
      .join(', ');
    const last = total[total.length - 1]!;
    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: high ? 'HIGH' : 'MEDIUM',
          vars: {
            avg: fmt(avg),
            duration: formatDuration(worst.durationMs),
            from: isoUtc(worst.start),
            peak: fmt(peak(worst.points)),
            top,
          },
          evidence: [
            {
              kind: 'series',
              description:
                'Tarefas esperando ao mesmo tempo, em média, em cada intervalo de coleta do trecho (todas as classes).',
              metric: 'db_wait_duration_ms',
              points: worst.points,
              values: {
                from: isoUtc(worst.start),
                to: isoUtc(worst.end),
                durationMs: worst.durationMs,
                average: avg,
                ongoing: last.t === worst.end,
              },
            },
            {
              kind: 'series',
              description: 'Média de tarefas em espera por classe no trecho.',
              metric: 'db_wait_duration_ms',
              values: Object.fromEntries(ranked.map(([c, v]) => [c, Math.round(v * 100) / 100])),
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                minWaitingTasks: ctx.params.minWaitingTasks,
                highWaitingTasks: ctx.params.highWaitingTasks,
                effectiveMinWaitingTasks: minThreshold,
                effectiveHighWaitingTasks: highThreshold,
                minDurationMs: ctx.params.minDurationMs,
                maxGapMs,
                intervalMs,
              },
            },
            baselineEvidence(base, minThreshold, ctx.params.minWaitingTasks),
          ],
        },
      ],
    };
  },
});
