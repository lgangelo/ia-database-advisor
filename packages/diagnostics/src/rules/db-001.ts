import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import type { RuleEvaluation } from '../types';
import { combineByTime, formatDuration, isoUtc, longestRun, min, runs } from '../series';

const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minDownMs: {
    value: 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'Tempo mínimo com db_up = 0 contínuo (da primeira à última amostra em falha) para abrir o finding.',
  },
  maxGapMs: {
    value: 2 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Buraco máximo entre amostras dentro do trecho; acima disso o trecho é quebrado.',
  },
} as const;

/**
 * DB-001 — Banco indisponível (PRODUCT §10.2). `db_up = 0` contínuo por pelo menos
 * `minDownMs`. Várias séries de `db_up` no mesmo instante: vale a pior (0).
 * Sem nenhuma amostra de `db_up` → `insufficient_data`; o silêncio é da DB-010.
 */
export const db001 = defineRule({
  id: 'DB-001',
  version: 1,
  title: 'Banco indisponível',
  dimension: 'disponibilidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_up'],
  params,
  defaultSeverity: 'CRITICAL',
  severityProvisional: true,
  findingTemplate:
    'A instância ficou inacessível para o agente por {duration}, a partir de {from}{status}.',
  recommendationTemplate:
    'Confirme se o serviço do banco está em execução e aceitando conexões no host, e se a rede entre o agente e o banco está liberada. Verifique o log de erros do banco no período a partir de {from}.',
  evaluate(ctx): RuleEvaluation {
    const points = combineByTime(ctx.series('db_up'), min);
    if (points.length === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma amostra de db_up na janela' };
    }
    const down = runs(points, (p) => p.v === 0, ctx.params.maxGapMs);
    const worst = longestRun(down.filter((r) => r.durationMs >= ctx.params.minDownMs));
    if (!worst) {
      return {
        status: 'ok',
        reason: down.length
          ? `${down.length} queda(s) mais curta(s) que ${formatDuration(ctx.params.minDownMs)}`
          : 'db_up = 1 em todas as amostras',
      };
    }
    const last = points[points.length - 1]!;
    const ongoing = last.t === worst.end;
    const recovery = points.find((p) => p.t > worst.end && p.v === 1);
    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: 'CRITICAL',
          vars: {
            duration: formatDuration(worst.durationMs),
            from: isoUtc(worst.start),
            status: ongoing
              ? ' e continuava inacessível na última coleta'
              : recovery
                ? `; voltou em ${isoUtc(recovery.t)}`
                : '',
          },
          evidence: [
            {
              kind: 'series',
              description: 'Coletas com db_up = 0 em sequência.',
              metric: 'db_up',
              points: worst.points,
              values: {
                from: isoUtc(worst.start),
                to: isoUtc(worst.end),
                downMs: worst.durationMs,
                ongoing,
                recoveredAt: recovery ? isoUtc(recovery.t) : null,
              },
            },
            {
              kind: 'threshold',
              description: 'Tempo mínimo de indisponibilidade contínua.',
              values: { minDownMs: ctx.params.minDownMs, maxGapMs: ctx.params.maxGapMs },
            },
          ],
        },
      ],
    };
  },
});
