import { ENGINES, METRIC_CATALOG, type MetricName } from '@advisor/contracts';
import { defineRule } from '../engine';
import { collectionIntervalMs, formatDuration, isoUtc, runs } from '../series';
import type { FindingDraft, Point, RuleContext } from '../types';

// Fontes dos valores: docs/DIAGNOSTICS.md §3 e docs/pesquisas/limiares-e-ciclo-de-vida.md A.4.
// minSilenceMs (piso de 5 min) é convenção nossa (provisório).
const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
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

/** Último instante em que qualquer métrica do coletor chegou, dentro da janela. */
const ALL_METRICS: readonly MetricName[] = METRIC_CATALOG.map((m) => m.name);

function lastSeen(ctx: RuleContext<K>, collector: string): number | null {
  let last: number | null = null;
  for (const metric of ALL_METRICS) {
    for (const s of ctx.series(metric)) {
      if (s.labels.collector !== collector) continue;
      const p = s.points[s.points.length - 1];
      if (p && (last === null || p.t > last)) last = p.t;
    }
  }
  return last;
}

/**
 * DB-010 — Falha de coleta (PRODUCT §10.2). Dois sinais, por coletor:
 * 1. silêncio: nenhuma amostra do coletor por mais de max(`missedIntervals` intervalos,
 *    `minSilenceMs`);
 * 2. falha explícita: `db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas
 *    e pelo menos `minFailureMs`.
 * Coletor esperado vem de `expectedCollectors`; coletor que só aparece nas séries
 * é avaliado pelo sinal 2. O sinal 2 não abre achado enquanto a DB-001 estiver ativa no
 * banco: com o banco fora, a falha de coleta é consequência.
 */
export const db010 = defineRule({
  id: 'DB-010',
  version: 2,
  title: 'Falha de coleta',
  dimension: 'saude_operacional',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  // O silêncio olha qualquer métrica do coletor: a leitura precisa trazer todas.
  metrics: ALL_METRICS,
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: false,
  findingTemplate: 'O coletor {collector} {problem}.',
  recommendationTemplate:
    'Verifique se o agente está em execução e alcança a plataforma, e consulte o log do agente para o coletor {collector} (timeout, permissão ou erro de consulta). {hint}',
  evaluate(ctx) {
    const expected = new Map(ctx.expectedCollectors.map((c) => [c.collector, c.intervalMs]));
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
    const databaseDown = ctx.isActive('DB-001');
    let suppressed = 0;
    for (const collector of collectors) {
      const intervalMs = expected.get(collector);
      if (intervalMs !== undefined) {
        const seen = lastSeen(ctx, collector);
        const silenceMs = ctx.windowEnd - (seen ?? ctx.windowStart);
        const limitMs = Math.max(intervalMs * ctx.params.missedIntervals, ctx.params.minSilenceMs);
        if (silenceMs > limitMs) {
          findings.push({
            subject: collector,
            severity: 'HIGH',
            vars: {
              collector,
              problem:
                seen === null
                  ? `não enviou dados em toda a janela de ${formatDuration(ctx.params.windowMs)}`
                  : `não envia dados há ${formatDuration(silenceMs)} (último dado em ${isoUtc(seen)})`,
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
                  silenceCoversWholeWindow: seen === null,
                },
              },
              {
                kind: 'threshold',
                description:
                  'Silêncio máximo tolerado = maior entre intervalo do coletor × intervalos perdidos e o piso.',
                values: {
                  intervalMs,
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

      const points = collectorPoints(ctx, collector);
      const stepMs = intervalMs ?? collectionIntervalMs([], points);
      const failing = runs(points, (p) => p.v === 0, Number.POSITIVE_INFINITY).filter(
        (r) =>
          r.points.length >= ctx.params.minConsecutiveFailures &&
          r.durationMs + stepMs >= ctx.params.minFailureMs,
      );
      const worst = failing.reduce<(typeof failing)[number] | undefined>(
        (a, r) => (!a || r.points.length >= a.points.length ? r : a),
        undefined,
      );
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

    if (findings.length) return { status: 'triggered', findings };
    // Não resolve achado aberto: a falha existe, só não é atribuída a esta regra.
    if (suppressed) {
      return {
        status: 'not_applicable',
        reason: `falha de coleta em ${suppressed} coletor(es) atribuída à DB-001 (banco indisponível)`,
      };
    }
    return { status: 'ok', reason: `${collectors.length} coletor(es) enviando dados sem falha` };
  },
});
