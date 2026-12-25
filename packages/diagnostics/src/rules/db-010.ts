import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import { collectionIntervalMs, formatDuration, isoUtc, runs } from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleContext } from '../types';

// Fontes dos valores: docs/DIAGNOSTICS.md §3 e docs/pesquisas/limiares-e-ciclo-de-vida.md A.4.
// minSilenceMs (piso de 5 min) é convenção nossa (provisório).
const params = {
  windowMs: {
    value: 4 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Janela olhada para trás: cobre 3 intervalos do maior intervalo de coleta permitido (1 h) e mais 1 h de folga (T-110).',
  },
  failureWindowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Falha explícita olha só o fim da janela: este período, ou (minConsecutiveFailures + 1) intervalos do coletor se for maior.',
  },
  missedIntervals: {
    value: 3,
    unit: 'count',
    provisional: false,
    description:
      'Intervalos de coleta sem nenhuma amostra do coletor para considerá-lo parado (silêncio > max(intervalo × N, minSilenceMs)).',
  },
  minSilenceMs: {
    value: 5 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Piso do silêncio tolerado, para intervalos de coleta curtos.',
  },
  minConsecutiveFailures: {
    value: 3,
    unit: 'count',
    provisional: false,
    description: 'Coletas seguidas com db_collector_up = 0 para abrir o finding.',
  },
  minFailureMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Tempo mínimo em falha explícita: da primeira à última coleta em falha mais um intervalo (cada coleta cobre o seu intervalo).',
  },
} as const;

type K = keyof typeof params;

function collectorPoints(ctx: RuleContext<K>, collector: string): Point[] {
  return ctx
    .series('db_collector_up')
    .filter((s) => s.labels.collector === collector)
    .flatMap((s) => s.points)
    .sort((a, b) => a.t - b.t);
}

/**
 * Último instante em que o coletor mandou algo, dentro da janela. Todo item do agente traz
 * `db_collector_up` (1 ou 0), então ele basta (T-110): ler o catálogo inteiro por 4 h seria caro.
 */
function lastSeen(ctx: RuleContext<K>, collector: string): number | null {
  const points = collectorPoints(ctx, collector);
  return points.length ? points[points.length - 1]!.t : null;
}

/**
 * DB-010 — Falha de coleta (PRODUCT §10.2). Dois sinais, por coletor:
 * 1. silêncio: nenhuma amostra do coletor por mais de max(`missedIntervals` intervalos,
 *    `minSilenceMs`);
 * 2. falha explícita: `db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas
 *    e pelo menos `minFailureMs`.
 * Intervalo de cada coletor esperado: o efetivo do ciclo dele (rápido ou lento, T-110).
 * Carência: o silêncio só conta a partir de `since` (cadastro do banco ou início do agente).
 * Dado em trânsito: com heartbeat recente informando buffer pendente que começa dentro do
 * limite, o silêncio é atraso de entrega, não coletor parado.
 * Coletor esperado vem de `expectedCollectors`; coletor que só aparece nas séries
 * é avaliado pelo sinal 2. O sinal 2 não abre achado enquanto a DB-001 estiver ativa no
 * banco: com o banco fora, a falha de coleta é consequência.
 */
export const db010 = defineRule({
  id: 'DB-010',
  version: 4,
  // Um dado que volta e some de novo não fecha e reabre o achado (T-126).
  resolveAfter: { ms: 5 * 60_000, cycle: 'fast' },
  title: 'Falha de coleta',
  dimension: 'saude_operacional',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_collector_up'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: false,
  findingTemplate: 'O coletor {collector} {problem}.',
  recommendationTemplate:
    'Verifique se o agente está em execução e alcança a plataforma, e consulte o log do agente para o coletor {collector} (timeout, permissão ou erro de consulta). {hint}',
  evaluate(ctx) {
    const expected = new Map(ctx.expectedCollectors.map((c) => [c.collector, c]));
    const seenInSeries = new Set(
      ctx
        .series('db_collector_up')
        .map((s) => s.labels.collector)
        .filter((c): c is string => typeof c === 'string' && c.length > 0),
    );
    const collectors = [...new Set([...expected.keys(), ...seenInSeries])].sort();
    if (collectors.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhum coletor esperado nem série db_collector_up na janela',
      };
    }

    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    const databaseDown = ctx.isActive('DB-001');
    let suppressed = 0;
    let inTransit = 0;
    for (const collector of collectors) {
      const exp = expected.get(collector);
      const intervalMs = exp?.intervalMs;
      let delayedNow = false;
      if (exp !== undefined && intervalMs !== undefined) {
        const seen = lastSeen(ctx, collector);
        const from = Math.max(seen ?? ctx.windowStart, exp.since ?? Number.NEGATIVE_INFINITY);
        const silenceMs = ctx.windowEnd - from;
        const limitMs = Math.max(intervalMs * ctx.params.missedIntervals, ctx.params.minSilenceMs);
        const backlog = ctx.agentBacklogFrom;
        const delayed = silenceMs > limitMs && backlog !== null && backlog <= from + limitMs;
        if (delayed) {
          inTransit++;
          delayedNow = true;
        }
        if (silenceMs > limitMs && !delayed) {
          findings.push({
            subject: collector,
            severity: 'HIGH',
            vars: {
              collector,
              problem:
                seen !== null
                  ? `não envia dados há ${formatDuration(silenceMs)} (último dado em ${isoUtc(seen)})`
                  : from > ctx.windowStart
                    ? `não enviou nenhum dado desde que passou a ser esperado, em ${isoUtc(from)}`
                    : `não enviou dados em toda a janela de ${formatDuration(ctx.params.windowMs)}`,
              hint: 'Sem dados, as demais regras desta instância ficam sem base.',
            },
            evidence: [
              {
                kind: 'absence',
                description: 'Nenhuma amostra do coletor depois do último dado recebido.',
                labels: { collector },
                values: {
                  lastSeenAt: seen === null ? null : isoUtc(seen),
                  silenceMs,
                  silenceCoversWholeWindow: seen === null && from <= ctx.windowStart,
                  expectedSince: exp.since === undefined ? null : isoUtc(exp.since),
                  agentBacklogFrom: backlog === null ? null : isoUtc(backlog),
                },
              },
              {
                kind: 'threshold',
                description:
                  'Silêncio máximo tolerado = maior entre intervalo do coletor × intervalos perdidos e o piso.',
                values: {
                  intervalMs,
                  cycle: exp.cycle ?? 'fast',
                  missedIntervals: ctx.params.missedIntervals,
                  minSilenceMs: ctx.params.minSilenceMs,
                  limitMs,
                },
              },
            ],
          });
          continue;
        }
      }

      const all = collectorPoints(ctx, collector);
      const stepMs = intervalMs ?? collectionIntervalMs([], all);
      const recentMs = Math.max(
        ctx.params.failureWindowMs,
        (ctx.params.minConsecutiveFailures + 1) * stepMs,
      );
      const points = all.filter((p) => p.t >= ctx.windowEnd - recentMs);
      const failing = runs(points, (p) => p.v === 0, Number.POSITIVE_INFINITY).filter(
        (r) =>
          r.points.length >= ctx.params.minConsecutiveFailures &&
          r.durationMs + stepMs >= ctx.params.minFailureMs,
      );
      const worst = failing.reduce<(typeof failing)[number] | undefined>(
        (a, r) => (!a || r.points.length >= a.points.length ? r : a),
        undefined,
      );
      if (!worst && !delayedNow) {
        cleared.push({ subject: collector, reason: `${collector} enviando dados sem falha` });
      }
      if (worst && databaseDown) {
        suppressed++;
      } else if (worst) {
        const last = points[points.length - 1];
        const ongoing = last !== undefined && last.t === worst.end;
        findings.push({
          subject: collector,
          severity: 'MEDIUM',
          vars: {
            collector,
            problem: `falhou em ${worst.points.length} coletas seguidas${ongoing ? ' e continua falhando' : ''}`,
            hint: 'Os dados deste coletor estão incompletos no período.',
          },
          evidence: [
            {
              kind: 'series',
              description: 'Coletas com db_collector_up = 0 em sequência.',
              metric: 'db_collector_up',
              labels: { collector },
              points: worst.points,
              values: {
                failures: worst.points.length,
                failingMs: worst.durationMs + stepMs,
                from: isoUtc(worst.start),
                to: isoUtc(worst.end),
                ongoing,
              },
            },
            {
              kind: 'threshold',
              description: 'Falhas seguidas e tempo em falha necessários para abrir o finding.',
              values: {
                minConsecutiveFailures: ctx.params.minConsecutiveFailures,
                minFailureMs: ctx.params.minFailureMs,
                intervalMs: stepMs,
              },
            },
          ],
        });
      }
    }

    if (findings.length) return { status: 'triggered', findings, cleared };
    // Não resolve achado aberto: a falha existe, só não é atribuída a esta regra.
    if (suppressed) {
      return {
        status: 'not_applicable',
        reason: `falha de coleta em ${suppressed} coletor(es) atribuída à DB-001 (banco indisponível)`,
      };
    }
    return {
      status: 'ok',
      reason: `${collectors.length} coletor(es) enviando dados sem falha${
        inTransit ? `; ${inTransit} com dados ainda no buffer do agente (atraso de entrega)` : ''
      }`,
    };
  },
});
