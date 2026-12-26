import { STANDBY_LIMITS, standbyLimits } from '@advisor/contracts';
import { defineRule } from '../engine';
import { combineByTime, formatSpan, isoUtc, slowIntervalMs, thin } from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

// "Pelo menos três vezes a frequência" da cópia e o exemplo de 45 min: log shipping da Microsoft
// (erros 14420 e 14421; sp_add_log_shipping_secondary_database). O dobro para HIGH é convenção nossa.
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás; contam as últimas coletas.',
  },
  cycles: {
    value: STANDBY_LIMITS.cycles,
    unit: 'count',
    provisional: true,
    description: 'Defasagem de quantas vezes o ritmo observado de chegada dos logs → MEDIUM.',
  },
  minLagMs: {
    value: STANDBY_LIMITS.minLagMs,
    unit: 'ms',
    provisional: true,
    description: 'Menor defasagem que vira problema (ritmo curto ou aplicação em tempo real).',
  },
  maxLagMs: {
    value: STANDBY_LIMITS.maxLagMs,
    unit: 'ms',
    provisional: true,
    description: 'Defasagem que é problema qualquer que seja o ritmo.',
  },
  highFactor: {
    value: STANDBY_LIMITS.highFactor,
    unit: 'count',
    provisional: true,
    description: 'Quantas vezes o limite → HIGH.',
  },
  minSamples: {
    value: 2,
    unit: 'count',
    provisional: true,
    description: 'Coletas seguidas acima do limite para abrir.',
  },
  maxRecentAgeMs: {
    value: 30 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta precisa ser deste período (ou 3 intervalos, se maior).',
  },
} as const;

const pointsOf = (list: readonly Series[], standby: string) =>
  combineByTime(
    list.filter((s) => s.labels.standby === standby),
    (v) => Math.max(...v),
  );
const at = (points: readonly Point[], t: number) => points.find((p) => p.t === t)?.v ?? null;

/**
 * DB-017 — Banco de reserva defasado. O limite vem do ritmo de cada banco, somado ao atraso combinado
 * na configuração. Sem banco de reserva conhecido nunca há problema; com um que não pôde ser medido, não
 * conclui nada. Vale para o que o banco principal alimenta (Data Guard ou envio de logs configurado no
 * Oracle) e para o próprio banco de reserva aberto para leitura.
 */
export const db017 = defineRule({
  id: 'DB-017',
  version: 1,
  resolveAfter: { ms: 0, cycle: 'slow' },
  title: 'Banco de reserva defasado',
  dimension: 'disponibilidade',
  engines: ['oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'db_standby_count',
    'db_standby_lag_ms',
    'db_standby_interval_ms',
    'db_standby_planned_delay_ms',
    'db_standby_destination_ok',
  ],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'O banco de reserva {standby} está {lag} atrás do principal (o limite para ele é {limit}).',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const count = combineByTime(ctx.series('db_standby_count'), (v) => Math.max(...v)).at(-1);
    const maxAgeMs = Math.max(
      ctx.params.maxRecentAgeMs,
      3 * slowIntervalMs(ctx.expectedCollectors),
    );
    if (!count || count.t < ctx.windowEnd - maxAgeMs) {
      return {
        status: 'insufficient_data',
        reason:
          'nenhuma coleta recente do banco de reserva (agente antigo, sem a permissão ou conectado numa PDB)',
      };
    }
    if (count.v === 0) return { status: 'ok', reason: 'nenhum banco de reserva conhecido' };

    const lags = ctx.series('db_standby_lag_ms');
    const names = [...new Set(lags.flatMap((s) => s.labels.standby ?? []))].sort();
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let pending = 0;
    for (const standby of names) {
      const points = pointsOf(lags, standby);
      const last = points.at(-1);
      // Não veio na última coleta: deixou de ser banco de reserva, ou não deu para medir.
      if (!last || last.t < count.t) {
        pending++;
        continue;
      }
      const intervalMs = at(pointsOf(ctx.series('db_standby_interval_ms'), standby), last.t);
      const plannedDelayMs = at(
        pointsOf(ctx.series('db_standby_planned_delay_ms'), standby),
        last.t,
      );
      const sending = at(pointsOf(ctx.series('db_standby_destination_ok'), standby), last.t);
      const { warnMs, highMs } = standbyLimits({ intervalMs, plannedDelayMs }, ctx.params);
      if (last.v < warnMs) {
        cleared.push({
          subject: standby,
          reason: `${standby} com ${formatSpan(last.v)} de defasagem, dentro do limite de ${formatSpan(warnMs)}`,
        });
        continue;
      }
      const recent = points.slice(-ctx.params.minSamples);
      const above = (limit: number) =>
        recent.length >= ctx.params.minSamples && recent.every((p) => p.v >= limit);
      if (!above(warnMs) && !ctx.isOpen(standby)) {
        pending++;
        continue;
      }
      findings.push({
        subject: standby,
        severity: above(highMs) ? 'HIGH' : 'MEDIUM',
        vars: {
          standby,
          lag: formatSpan(last.v),
          limit: formatSpan(warnMs),
          action:
            (sending === 0
              ? `O envio de logs para ${standby} está com erro ou desligado: confira a rede e o destino no banco principal. `
              : `Confira em ${standby} se a aplicação dos logs está rodando, e entre os dois bancos, a rede e o espaço em disco. `) +
            'Até corrigir, não conte com o banco de reserva: se o principal falhar, o que mudou nesse período se perde.',
        },
        evidence: [
          {
            kind: 'series',
            description:
              'Há quanto tempo são os dados mais novos já aplicados no banco de reserva.',
            metric: 'db_standby_lag_ms',
            labels: { standby },
            points: thin(points, 60),
            values: {
              lagMs: Math.round(last.v),
              appliedUntil: isoUtc(last.t - last.v),
              ...(intervalMs === null ? {} : { expectedEveryMs: intervalMs }),
              ...(plannedDelayMs === null ? {} : { plannedDelayMs }),
              ...(sending === null ? {} : { destinationOk: sending === 1 }),
              lastAt: isoUtc(last.t),
            },
          },
          {
            kind: 'threshold',
            description: 'Limites aplicados a este banco de reserva.',
            values: { lagLimitMs: warnMs, highLimitMs: highMs, minSamples: ctx.params.minSamples },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (pending > 0 || names.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'banco de reserva sem medida de defasagem conclusiva na última coleta',
      };
    }
    return { status: 'ok', reason: `${cleared.length} banco(s) de reserva em dia` };
  },
});
