import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import { combineByTime, counterSteps, formatDuration, isoUtc } from '../series';
import type { RuleEvaluation } from '../types';

const maxOf = (vs: number[]): number => Math.max(...vs);

// Fontes: docs/DIAGNOSTICS.md §3. highPerMinute vem do awesome-prometheus-alerts
// (pesquisa A.2: "deadlocks > 5/min"); o resto é convenção nossa (provisório).
const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minIntervalsWithDeadlock: {
    value: 2,
    unit: 'count',
    provisional: true,
    description:
      'Intervalos de coleta distintos com deadlock na janela para caracterizar recorrência (MEDIUM).',
  },
  highPerMinute: {
    value: 5,
    unit: 'count',
    provisional: false,
    description:
      'Deadlocks por minuto, num intervalo de coleta, acima dos quais a severidade é HIGH.',
  },
} as const;

/**
 * DB-003 — Deadlocks recorrentes (PRODUCT §10.2). `db_deadlocks_total` é contador da
 * instância; a regra olha os aumentos entre coletas seguidas (reset conta o valor novo).
 * - MEDIUM: deadlock em `minIntervalsWithDeadlock` ou mais intervalos distintos da janela
 *   (um episódio isolado não é recorrência);
 * - HIGH: algum intervalo com mais de `highPerMinute` deadlocks por minuto.
 * Menos de duas amostras na janela → `insufficient_data`.
 */
export const db003 = defineRule({
  id: 'DB-003',
  version: 1,
  title: 'Deadlocks recorrentes',
  dimension: 'concorrencia',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_deadlocks_total'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'Ocorreram {count} deadlock(s) em {intervals} coleta(s) diferentes nos últimos {window}, o último registrado em {last}{burst}.',
  recommendationTemplate:
    'Identifique as transações envolvidas no grafo do deadlock (SQL Server: sessão system_health do Extended Events; PostgreSQL: log do servidor com log_lock_waits) e padronize a ordem de acesso às tabelas. Transações curtas e índices que evitem varreduras durante atualizações reduzem a chance de deadlock.',
  evaluate(ctx): RuleEvaluation {
    const points = combineByTime(ctx.series('db_deadlocks_total'), maxOf);
    if (points.length < 2) {
      return {
        status: 'insufficient_data',
        reason: 'menos de duas amostras de db_deadlocks_total na janela',
      };
    }
    const steps = counterSteps(points);
    const withDeadlock = steps.filter((s) => s.increase > 0);
    const count = withDeadlock.reduce((a, s) => a + s.increase, 0);
    const rate = (s: (typeof steps)[number]) =>
      s.increase / Math.max((s.t - s.from) / 60_000, 1e-9);
    const burst = withDeadlock.filter((s) => rate(s) > ctx.params.highPerMinute);
    const recurring = withDeadlock.length >= ctx.params.minIntervalsWithDeadlock;
    if (!recurring && burst.length === 0) {
      return {
        status: 'ok',
        reason: count
          ? `${count} deadlock(s) em ${withDeadlock.length} coleta(s), abaixo da recorrência`
          : 'nenhum deadlock na janela',
      };
    }
    const worst = burst.reduce<(typeof steps)[number] | undefined>(
      (a, s) => (!a || rate(s) > rate(a) ? s : a),
      undefined,
    );
    const last = withDeadlock[withDeadlock.length - 1]!;
    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: worst ? 'HIGH' : 'MEDIUM',
          vars: {
            count,
            intervals: withDeadlock.length,
            window: formatDuration(ctx.params.windowMs),
            last: isoUtc(last.t),
            burst: worst
              ? `; pico de ${Math.round(rate(worst) * 10) / 10} por minuto entre ${isoUtc(worst.from)} e ${isoUtc(worst.t)}`
              : '',
          },
          evidence: [
            {
              kind: 'series',
              description: 'Deadlocks em cada intervalo de coleta com aumento do contador.',
              metric: 'db_deadlocks_total',
              points: withDeadlock.map((s) => ({ t: s.t, v: s.increase })),
              values: { count, intervals: withDeadlock.length, from: isoUtc(points[0]!.t) },
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                minIntervalsWithDeadlock: ctx.params.minIntervalsWithDeadlock,
                highPerMinute: ctx.params.highPerMinute,
                peakPerMinute: worst ? rate(worst) : null,
              },
            },
          ],
        },
      ],
    };
  },
});
