import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import {
  combineByTime,
  formatDuration,
  formatPercent,
  isoUtc,
  longestRun,
  peak,
  runs,
  valueAt,
} from '../series';
import type { Point, RuleEvaluation } from '../types';

const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  saturationRatio: {
    value: 0.9,
    unit: 'ratio',
    provisional: true,
    description: 'Uso (conexões abertas ÷ limite) a partir do qual a amostra conta como saturada.',
  },
  criticalRatio: {
    value: 0.98,
    unit: 'ratio',
    provisional: true,
    description: 'Pico de uso no trecho que eleva a severidade para CRITICAL.',
  },
  minDurationMs: {
    value: 5 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Tempo mínimo com uso acima de saturationRatio para abrir o finding.',
  },
  maxGapMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Buraco máximo entre amostras dentro do trecho; acima disso o trecho é quebrado.',
  },
} as const;

const maxOf = (vs: number[]): number => Math.max(...vs);

/**
 * DB-004 — Saturação de conexões (PRODUCT §10.2). Uso = `db_connections_total`
 * ÷ `db_connections_max` (limite mais recente informado até o instante da amostra).
 * Finding quando o uso fica ≥ `saturationRatio` por pelo menos `minDurationMs`.
 */
export const db004 = defineRule({
  id: 'DB-004',
  version: 1,
  title: 'Saturação de conexões',
  dimension: 'capacidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_connections_total', 'db_connections_max'],
  params,
  defaultSeverity: 'HIGH',
  severityProvisional: true,
  findingTemplate:
    'As conexões ficaram em {usage} ou mais do limite por {duration}, a partir de {from} (pico de {peak}: {peakConnections} de {limit}).',
  recommendationTemplate:
    'Verifique se a aplicação devolve as conexões ao pool e se há sessões ociosas presas. Aumentar o limite de conexões só depois de confirmar que a memória do servidor comporta, e de preferência com pool de conexões na aplicação.',
  evaluate(ctx): RuleEvaluation {
    // Uma série por instância; se vier repetida no mesmo instante, vale o maior valor.
    const totals = combineByTime(ctx.series('db_connections_total'), maxOf);
    const limits = combineByTime(ctx.series('db_connections_max'), maxOf);
    if (totals.length === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma amostra de db_connections_total' };
    }
    if (limits.length === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma amostra de db_connections_max' };
    }

    const usage: Point[] = [];
    const limitAt = new Map<number, number>();
    const totalAt = new Map<number, number>();
    for (const p of totals) {
      const limit = valueAt(limits, p.t);
      if (limit === undefined || limit <= 0) continue;
      usage.push({ t: p.t, v: p.v / limit });
      limitAt.set(p.t, limit);
      totalAt.set(p.t, p.v);
    }
    if (usage.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhum limite de conexões conhecido no instante das amostras',
      };
    }

    const saturated = runs(usage, (p) => p.v >= ctx.params.saturationRatio, ctx.params.maxGapMs);
    const worst = longestRun(saturated.filter((r) => r.durationMs >= ctx.params.minDurationMs));
    if (!worst) {
      return {
        status: 'ok',
        reason: `uso máximo de ${formatPercent(peak(usage))} do limite sem saturação sustentada`,
      };
    }

    const top = peak(worst.points);
    const peakAt = worst.points.find((p) => p.v === top)!.t;
    const last = usage[usage.length - 1]!;
    const inRun = (p: Point) => p.t >= worst.start && p.t <= worst.end;

    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: top >= ctx.params.criticalRatio ? 'CRITICAL' : 'HIGH',
          vars: {
            usage: formatPercent(ctx.params.saturationRatio),
            duration: formatDuration(worst.durationMs),
            from: isoUtc(worst.start),
            peak: formatPercent(top),
            peakConnections: totalAt.get(peakAt)!,
            limit: limitAt.get(peakAt)!,
          },
          evidence: [
            {
              kind: 'series',
              description: 'Uso de conexões (abertas ÷ limite) em cada coleta do trecho.',
              points: worst.points,
              values: {
                from: isoUtc(worst.start),
                to: isoUtc(worst.end),
                durationMs: worst.durationMs,
                peakRatio: top,
                peakAt: isoUtc(peakAt),
                ongoing: last.t === worst.end,
              },
            },
            {
              kind: 'series',
              description: 'Conexões abertas no trecho.',
              metric: 'db_connections_total',
              points: totals.filter(inRun),
            },
            {
              kind: 'series',
              description: 'Limite de conexões configurado usado no cálculo.',
              metric: 'db_connections_max',
              values: { limitAtPeak: limitAt.get(peakAt)! },
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                saturationRatio: ctx.params.saturationRatio,
                criticalRatio: ctx.params.criticalRatio,
                minDurationMs: ctx.params.minDurationMs,
              },
            },
          ],
        },
      ],
    };
  },
});
