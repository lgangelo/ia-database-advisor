import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation } from '../types';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatDuration,
  isoUtc,
  longestRun,
  min,
  runs,
} from '../series';

// Fontes dos valores: docs/DIAGNOSTICS.md §3 e docs/pesquisas/limiares-e-ciclo-de-vida.md A.1.
const params = {
  windowMs: {
    value: 4 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Leitura para trás: cobre o maior intervalo de coleta permitido (1 h). O que conta é recentMs.',
  },
  recentMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Período avaliado, até o fim da janela: este valor ou 3 intervalos de coleta, se for maior.',
  },
  minDownMs: {
    value: 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Tempo mínimo com db_up = 0 contínuo (da primeira à última amostra em falha) para abrir o finding.',
  },
  minDownSamples: {
    value: 2,
    unit: 'count',
    provisional: false,
    description: 'Amostras seguidas em falha exigidas além do tempo mínimo.',
  },
  maxGapMs: {
    value: 2 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Buraco máximo entre amostras dentro do trecho (vale o maior entre este valor e 2 intervalos de coleta).',
  },
  flapWindowMs: {
    value: 10 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Período, até o fim da janela, em que as transições de db_up são contadas.',
  },
  flapMinTransitions: {
    value: 4,
    unit: 'count',
    provisional: false,
    description: 'Transições disponível ↔ indisponível no período que caracterizam oscilação.',
  },
} as const;

/** Transições entre amostras seguidas (0 ↔ diferente de 0) com t ≥ `from`. */
function transitions(points: readonly Point[], from: number): Point[] {
  const out: Point[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    if (prev.t >= from && (prev.v === 0) !== (cur.v === 0)) out.push(cur);
  }
  return out;
}

/**
 * DB-001 — Banco indisponível (PRODUCT §10.2). Dois sinais:
 * 1. queda: `db_up = 0` contínuo por pelo menos `minDownMs` e `minDownSamples` amostras
 *    → CRITICAL (subject `instance`);
 * 2. oscilação: `flapMinTransitions` ou mais transições em `flapWindowMs` → HIGH
 *    (subject `flapping`). Cada coleta boa zera a contagem da queda, então um banco que
 *    cai e volta a cada minuto nunca abriria o sinal 1.
 * Várias séries de `db_up` no mesmo instante: vale a pior (0). Sem nenhuma amostra de
 * `db_up` → `insufficient_data`; o silêncio é da DB-010.
 */
export const db001 = defineRule({
  id: 'DB-001',
  version: 4,
  title: 'Banco indisponível',
  dimension: 'disponibilidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_up'],
  params,
  defaultSeverity: 'CRITICAL',
  severityProvisional: false,
  findingTemplate: '{text}',
  recommendationTemplate:
    'Confirme se o serviço do banco está em execução e aceitando conexões no host, e se a rede entre o agente e o banco está liberada. Verifique o log de erros do banco no período a partir de {from}.',
  evaluate(ctx): RuleEvaluation {
    const all = combineByTime(ctx.series('db_up'), min);
    const intervalMs = collectionIntervalMs(ctx.expectedCollectors, all);
    const recentMs = Math.max(ctx.params.recentMs, 3 * intervalMs);
    const points = all.filter((p) => p.t >= ctx.windowEnd - recentMs);
    if (points.length === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma amostra de db_up na janela' };
    }
    const maxGapMs = effectiveMaxGapMs(ctx.params.maxGapMs, intervalMs);
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];

    const down = runs(points, (p) => p.v === 0, maxGapMs);
    const worst = longestRun(
      down.filter(
        (r) => r.durationMs >= ctx.params.minDownMs && r.points.length >= ctx.params.minDownSamples,
      ),
    );
    if (worst) {
      const last = points[points.length - 1]!;
      const ongoing = last.t === worst.end;
      const recovery = points.find((p) => p.t > worst.end && p.v === 1);
      const status = ongoing
        ? ' e continuava inacessível na última coleta'
        : recovery
          ? `; voltou em ${isoUtc(recovery.t)}`
          : '';
      findings.push({
        subject: 'instance',
        severity: 'CRITICAL',
        vars: {
          text: `A instância ficou inacessível para o agente por ${formatDuration(worst.durationMs)}, a partir de ${isoUtc(worst.start)}${status}.`,
          from: isoUtc(worst.start),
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
              samples: worst.points.length,
              ongoing,
              recoveredAt: recovery ? isoUtc(recovery.t) : null,
            },
          },
          {
            kind: 'threshold',
            description: 'Tempo e amostras mínimos de indisponibilidade contínua.',
            values: {
              minDownMs: ctx.params.minDownMs,
              minDownSamples: ctx.params.minDownSamples,
              maxGapMs,
              intervalMs,
            },
          },
        ],
      });
    }

    const flapFrom = ctx.windowEnd - ctx.params.flapWindowMs;
    const changes = transitions(points, flapFrom);
    if (changes.length >= ctx.params.flapMinTransitions) {
      const inPeriod = points.filter((p) => p.t >= flapFrom);
      findings.push({
        subject: 'flapping',
        severity: 'HIGH',
        vars: {
          text: `A disponibilidade da instância oscilou ${changes.length} vezes entre disponível e inacessível em ${formatDuration(ctx.params.flapWindowMs)}, a partir de ${isoUtc(inPeriod[0]!.t)}.`,
          from: isoUtc(inPeriod[0]!.t),
        },
        evidence: [
          {
            kind: 'series',
            description: 'Coletas de db_up no período da oscilação.',
            metric: 'db_up',
            points: inPeriod,
            values: {
              transitions: changes.length,
              transitionsAt: changes.map((p) => isoUtc(p.t)).join(', '),
            },
          },
          {
            kind: 'threshold',
            description: 'Transições mínimas no período para caracterizar oscilação.',
            values: {
              flapWindowMs: ctx.params.flapWindowMs,
              flapMinTransitions: ctx.params.flapMinTransitions,
            },
          },
        ],
      });
    }

    // No meio de uma queda nova, ainda curta, não fecha a anterior.
    if (!worst && points[points.length - 1]!.v !== 0) {
      cleared.push({ subject: 'instance', reason: 'nenhuma queda sustentada na janela' });
    }
    if (changes.length < ctx.params.flapMinTransitions) {
      cleared.push({
        subject: 'flapping',
        reason: `${changes.length} transição(ões) em ${formatDuration(ctx.params.flapWindowMs)}`,
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    // Achado aberto e última coleta em falha: ainda não dá para dizer que o banco voltou.
    if (points[points.length - 1]!.v === 0 && ctx.isActive('DB-001')) {
      return {
        status: 'insufficient_data',
        reason: 'última coleta com o banco inacessível; queda anterior segue aberta',
      };
    }
    return {
      status: 'ok',
      reason: down.length
        ? `${down.length} queda(s) mais curta(s) que ${formatDuration(ctx.params.minDownMs)} e ${changes.length} transição(ões) em ${formatDuration(ctx.params.flapWindowMs)}`
        : 'db_up = 1 em todas as amostras',
    };
  },
});
