import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import { combineByTime, formatDuration, isoUtc, longestRun, peak, runs, sum } from '../series';
import type { RuleEvaluation } from '../types';

const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minBlockedSessions: {
    value: 1,
    unit: 'sessions',
    provisional: true,
    description: 'Sessões bloqueadas (soma de todos os bancos da instância) para contar a amostra.',
  },
  minDurationMs: {
    value: 2 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Tempo mínimo com bloqueio contínuo para abrir o finding.',
  },
  highBlockedSessions: {
    value: 10,
    unit: 'sessions',
    provisional: true,
    description: 'Pico de sessões bloqueadas no trecho que eleva a severidade para HIGH.',
  },
  maxGapMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Buraco máximo entre amostras dentro do trecho; acima disso o trecho é quebrado.',
  },
} as const;

/**
 * DB-002 — Sessões bloqueadas (PRODUCT §10.2). Soma `db_blocked_sessions` de todos
 * os bancos em cada instante e procura bloqueio contínuo (≥ `minBlockedSessions`)
 * por pelo menos `minDurationMs`. Bloqueio curto é normal em OLTP; o que importa é
 * bloqueio que persiste.
 */
export const db002 = defineRule({
  id: 'DB-002',
  version: 1,
  title: 'Sessões bloqueadas',
  dimension: 'concorrencia',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_blocked_sessions'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'Houve sessões bloqueadas por {duration} seguidos, a partir de {from}, com pico de {peak} sessão(ões){where}.',
  recommendationTemplate:
    'Identifique a sessão que mantém o lock (cabeça da cadeia de bloqueio) e a transação dela: transações longas ou abertas sem commit são a causa mais comum. Avalie com o responsável pela aplicação antes de encerrar qualquer sessão.',
  evaluate(ctx): RuleEvaluation {
    const series = ctx.series('db_blocked_sessions');
    const points = combineByTime(series, sum);
    if (points.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de db_blocked_sessions na janela',
      };
    }
    const blocked = runs(points, (p) => p.v >= ctx.params.minBlockedSessions, ctx.params.maxGapMs);
    const worst = longestRun(blocked.filter((r) => r.durationMs >= ctx.params.minDurationMs));
    if (!worst) {
      return {
        status: 'ok',
        reason: blocked.length
          ? `${blocked.length} bloqueio(s) mais curto(s) que ${formatDuration(ctx.params.minDurationMs)}`
          : 'nenhuma sessão bloqueada na janela',
      };
    }

    const top = peak(worst.points);
    const peakAt = worst.points.find((p) => p.v === top)!.t;
    // Distribuição por banco no instante do pico (label `database`, quando enviado).
    const byDatabase: Record<string, number> = {};
    for (const s of series) {
      const p = s.points.find((x) => x.t === peakAt);
      if (p && p.v > 0) {
        const db = s.labels.database ?? '(instância)';
        byDatabase[db] = (byDatabase[db] ?? 0) + p.v;
      }
    }
    const dbs = Object.keys(byDatabase).filter((d) => d !== '(instância)');
    const last = points[points.length - 1]!;

    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: top >= ctx.params.highBlockedSessions ? 'HIGH' : 'MEDIUM',
          vars: {
            duration: formatDuration(worst.durationMs),
            from: isoUtc(worst.start),
            peak: top,
            where: dbs.length ? ` (bancos: ${dbs.sort().join(', ')})` : '',
          },
          evidence: [
            {
              kind: 'series',
              description: 'Sessões bloqueadas (soma dos bancos) em cada coleta do trecho.',
              metric: 'db_blocked_sessions',
              points: worst.points,
              values: {
                from: isoUtc(worst.start),
                to: isoUtc(worst.end),
                durationMs: worst.durationMs,
                peak: top,
                peakAt: isoUtc(peakAt),
                ongoing: last.t === worst.end,
              },
            },
            {
              kind: 'series',
              description: 'Sessões bloqueadas por banco no instante do pico.',
              metric: 'db_blocked_sessions',
              values: byDatabase,
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                minBlockedSessions: ctx.params.minBlockedSessions,
                minDurationMs: ctx.params.minDurationMs,
                highBlockedSessions: ctx.params.highBlockedSessions,
              },
            },
          ],
        },
      ],
    };
  },
});
