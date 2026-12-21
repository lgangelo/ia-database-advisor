import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatDuration,
  formatPercent,
  isoUtc,
  longestRun,
  peak,
  type Run,
  runs,
  valueAt,
} from '../series';
import type { Point, RuleEvaluation } from '../types';

// Fontes dos valores: docs/DIAGNOSTICS.md §3 e docs/pesquisas/limiares-e-ciclo-de-vida.md A.3.
// criticalRatio (95%) é convenção nossa (provisório).
const params = {
  windowMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  saturationRatio: {
    value: 0.85,
    unit: 'ratio',
    provisional: false,
    description: 'Uso (conexões abertas ÷ limite) a partir do qual a amostra conta como saturada.',
  },
  minDurationMs: {
    value: 5 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Tempo mínimo com uso acima de saturationRatio para abrir o finding (HIGH).',
  },
  criticalRatio: {
    value: 0.95,
    unit: 'ratio',
    provisional: true,
    description: 'Uso que, sustentado por criticalMinDurationMs, abre o finding como CRITICAL.',
  },
  criticalMinDurationMs: {
    value: 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Tempo mínimo com uso acima de criticalRatio (pico isolado de uma coleta não conta).',
  },
  resolveBelowRatio: {
    value: 0.8,
    unit: 'ratio',
    provisional: false,
    description:
      'Histerese: achado aberto só é resolvido quando o uso da última coleta fica abaixo deste valor.',
  },
  maxGapMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: false,
    description:
      'Buraco máximo entre amostras dentro do trecho (vale o maior entre este valor e 2 intervalos de coleta).',
  },
} as const;

/**
 * Valor de `db_connections_max` do SQL Server com `user connections = 0` (sem limite
 * configurado): o agente envia `@@MAX_CONNECTIONS`. Nesse caso a regra não informa nada.
 * Agente com `db_connections_usable_max` envia 0 explícito no mesmo caso.
 */
export const SQLSERVER_UNLIMITED_CONNECTIONS = 32_767;

const maxOf = (vs: number[]): number => Math.max(...vs);

/**
 * DB-004 — Saturação de conexões (PRODUCT §10.2). Uso = `db_connections_total` ÷ limite
 * utilizável (`db_connections_usable_max`, sem os slots reservados; agente antigo sem
 * essa métrica: `db_connections_max`), com o limite mais recente até o instante da amostra.
 * - HIGH: uso ≥ `saturationRatio` por pelo menos `minDurationMs`;
 * - CRITICAL: uso ≥ `criticalRatio` por pelo menos `criticalMinDurationMs`;
 * - histerese: com achado aberto, continua disparado enquanto a última coleta estiver
 *   em `resolveBelowRatio` ou mais.
 * Sem limite configurado (`db_connections_usable_max` = 0, ou SQL Server com 32.767 em
 * `db_connections_max`) → `not_applicable`.
 */
export const db004 = defineRule({
  id: 'DB-004',
  version: 3,
  title: 'Saturação de conexões',
  dimension: 'capacidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_connections_total', 'db_connections_usable_max', 'db_connections_max'],
  params,
  defaultSeverity: 'HIGH',
  severityProvisional: false,
  findingTemplate:
    'As conexões ficaram em {usage} ou mais do limite por {duration}, a partir de {from} (pico de {peak}: {peakConnections} de {limit}).',
  recommendationTemplate:
    'Verifique se a aplicação devolve as conexões ao pool e se há sessões ociosas presas. Aumentar o limite de conexões só depois de confirmar que a memória do servidor comporta, e de preferência com pool de conexões na aplicação.',
  evaluate(ctx): RuleEvaluation {
    // Uma série por instância; se vier repetida no mesmo instante, vale o maior valor.
    const totals = combineByTime(ctx.series('db_connections_total'), maxOf);
    const usable = combineByTime(ctx.series('db_connections_usable_max'), maxOf);
    const limitMetric = usable.length ? 'db_connections_usable_max' : 'db_connections_max';
    const limits = usable.length ? usable : combineByTime(ctx.series('db_connections_max'), maxOf);
    if (totals.length === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma amostra de db_connections_total' };
    }
    if (limits.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de db_connections_usable_max nem de db_connections_max',
      };
    }
    const latestLimit = limits[limits.length - 1]!.v;
    if (usable.length && latestLimit === 0) {
      return { status: 'not_applicable', reason: 'sem limite de conexões configurado' };
    }
    if (
      !usable.length &&
      ctx.instance.engine === 'sqlserver' &&
      latestLimit >= SQLSERVER_UNLIMITED_CONNECTIONS
    ) {
      return {
        status: 'not_applicable',
        reason: 'SQL Server sem limite de conexões configurado (user connections = 0)',
      };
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

    const intervalMs = collectionIntervalMs(ctx.expectedCollectors, usage);
    const maxGapMs = effectiveMaxGapMs(ctx.params.maxGapMs, intervalMs);
    const last = usage[usage.length - 1]!;
    const above = (ratio: number) => runs(usage, (p) => p.v >= ratio, maxGapMs);

    const critical = longestRun(
      above(ctx.params.criticalRatio).filter(
        (r) => r.durationMs >= ctx.params.criticalMinDurationMs,
      ),
    );
    const saturatedRuns = above(ctx.params.saturationRatio);
    let worst: Run | undefined;
    let usageFloor = ctx.params.saturationRatio;
    let reason: 'critical' | 'saturation' | 'hysteresis';
    if (critical) {
      // O trecho acima de saturationRatio que contém o trecho crítico.
      worst = saturatedRuns.find((r) => r.start <= critical.start && r.end >= critical.end);
      reason = 'critical';
    } else {
      worst = longestRun(saturatedRuns.filter((r) => r.durationMs >= ctx.params.minDurationMs));
      reason = 'saturation';
    }
    if (!worst && ctx.isOpen('instance') && last.v >= ctx.params.resolveBelowRatio) {
      // Histerese: o trecho em curso acima do limiar de resolução mantém o achado.
      worst = above(ctx.params.resolveBelowRatio).find((r) => r.end === last.t);
      usageFloor = ctx.params.resolveBelowRatio;
      reason = 'hysteresis';
    }
    if (!worst) {
      return {
        status: 'ok',
        reason: ctx.isOpen('instance')
          ? `uso de ${formatPercent(last.v)} na última coleta, abaixo de ${formatPercent(ctx.params.resolveBelowRatio)}`
          : `uso máximo de ${formatPercent(peak(usage))} do limite sem saturação sustentada`,
      };
    }

    const run = worst;
    const top = peak(run.points);
    const peakAt = run.points.find((p) => p.v === top)!.t;
    const inRun = (p: Point) => p.t >= run.start && p.t <= run.end;

    return {
      status: 'triggered',
      findings: [
        {
          subject: 'instance',
          severity: reason === 'critical' ? 'CRITICAL' : 'HIGH',
          vars: {
            usage: formatPercent(usageFloor),
            duration: formatDuration(run.durationMs),
            from: isoUtc(run.start),
            peak: formatPercent(top),
            peakConnections: totalAt.get(peakAt)!,
            limit: limitAt.get(peakAt)!,
          },
          evidence: [
            {
              kind: 'series',
              description: 'Uso de conexões (abertas ÷ limite) em cada coleta do trecho.',
              points: run.points,
              values: {
                from: isoUtc(run.start),
                to: isoUtc(run.end),
                durationMs: run.durationMs,
                peakRatio: top,
                peakAt: isoUtc(peakAt),
                ongoing: last.t === run.end,
                reason,
                criticalMs: critical ? critical.durationMs : null,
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
              description: 'Limite de conexões usado no cálculo.',
              metric: limitMetric,
              values: { limitAtPeak: limitAt.get(peakAt)!, limitMetric },
            },
            {
              kind: 'threshold',
              description: 'Limiares aplicados.',
              values: {
                saturationRatio: ctx.params.saturationRatio,
                minDurationMs: ctx.params.minDurationMs,
                criticalRatio: ctx.params.criticalRatio,
                criticalMinDurationMs: ctx.params.criticalMinDurationMs,
                resolveBelowRatio: ctx.params.resolveBelowRatio,
                maxGapMs,
                intervalMs,
              },
            },
          ],
        },
      ],
    };
  },
});
