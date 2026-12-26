import { ENGINES } from '@advisor/contracts';
import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatBytes,
  formatDuration,
  formatPercent,
  isoUtc,
  min,
  sustainedAtEnd,
  thin,
} from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Dias inteiros olhados na tendência longa e quantos dias ela precisa cobrir (um ciclo semanal). */
const TREND_BLOCKS = 9;
const MIN_TREND_SPAN_DAYS = 7;
const MIN_TREND_RATES = 5;
/** Horas com medida para um dia contar, e dias anteriores para conhecer o ciclo do disco. */
const MIN_HOURS_PER_DAY = 18;
const MIN_CYCLE_DAYS = 3;

// Fontes em docs/pesquisas/limiares-e-ciclo-de-vida.md (adendo 3).
const params = {
  windowMs: {
    value: TREND_BLOCKS * DAY_MS,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás: 9 dias, para a tendência cobrir uma semana inteira.',
  },
  lowFreeRatio: {
    value: 0.2,
    unit: 'ratio',
    provisional: false,
    description: 'Espaço livre abaixo desta fração, junto de lowFreeBytes → MEDIUM.',
  },
  lowFreeBytes: {
    value: 10 * GIB,
    unit: 'bytes',
    provisional: false,
    description: 'Espaço livre abaixo deste tamanho, junto de lowFreeRatio → MEDIUM.',
  },
  highFreeRatio: {
    value: 0.1,
    unit: 'ratio',
    provisional: false,
    description: 'Espaço livre abaixo desta fração, junto de highFreeBytes → HIGH.',
  },
  highFreeBytes: {
    value: 5 * GIB,
    unit: 'bytes',
    provisional: false,
    description: 'Espaço livre abaixo deste tamanho, junto de highFreeRatio → HIGH.',
  },
  criticalFreeRatio: {
    value: 0.05,
    unit: 'ratio',
    provisional: false,
    description: 'Espaço livre abaixo desta fração, junto de criticalFreeBytes → CRITICAL.',
  },
  criticalFreeBytes: {
    value: 1000 * MIB,
    unit: 'bytes',
    provisional: false,
    description: 'Espaço livre abaixo deste tamanho, junto de criticalFreeRatio → CRITICAL.',
  },
  minDurationMs: {
    value: 5 * MIN_MS,
    unit: 'ms',
    provisional: false,
    description: 'Tempo seguido com pouco espaço, até a última coleta, para abrir.',
  },
  forecastMaxFreeRatio: {
    value: 0.4,
    unit: 'ratio',
    provisional: false,
    description: 'A projeção só vale com espaço livre abaixo desta fração.',
  },
  forecastNoHistoryFreeRatio: {
    value: 0.2,
    unit: 'ratio',
    provisional: true,
    description:
      'Sem dias anteriores para conhecer o ciclo do disco, a projeção de 24 h só vale abaixo desta fração.',
  },
  forecastSpanMs: {
    value: 6 * HOUR_MS,
    unit: 'ms',
    provisional: false,
    description: 'Período usado para medir o ritmo da projeção de 24 h.',
  },
  highIfFullWithinMs: {
    value: DAY_MS,
    unit: 'ms',
    provisional: false,
    description: 'Enche antes deste prazo no ritmo das últimas 6 h → HIGH.',
  },
  mediumIfFullWithinMs: {
    value: 7 * DAY_MS,
    unit: 'ms',
    provisional: true,
    description: 'Enche antes deste prazo na tendência dos últimos dias → MEDIUM.',
  },
  belowUsualRatio: {
    value: 0.9,
    unit: 'ratio',
    provisional: true,
    description:
      'A projeção de 24 h só vale com o livre abaixo desta parte do menor valor dos dias anteriores.',
  },
  resolveMargin: {
    value: 1.1,
    unit: 'ratio',
    provisional: true,
    description: 'Histerese: aberto, só resolve com folga deste fator sobre o limite de MEDIUM.',
  },
  maxGapMs: {
    value: 5 * MIN_MS,
    unit: 'ms',
    provisional: true,
    description: 'Maior intervalo sem coleta aceito (ou 2 intervalos de coleta, se for maior).',
  },
  maxRecentAgeMs: {
    value: 30 * MIN_MS,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta do disco precisa ser deste período; senão, não avalia.',
  },
} as const;

/** /boot cheio impede atualizar o kernel, não para o banco. */
const ignored = (mount: string) => /^\/boot(\/|$)/.test(mount);

function byMount(series: readonly Series[]): Map<string, Point[]> {
  const groups = new Map<string, Series[]>();
  for (const s of series) {
    const mount = s.labels.mount;
    if (mount && !ignored(mount)) groups.set(mount, [...(groups.get(mount) ?? []), s]);
  }
  return new Map([...groups].map(([m, g]) => [m, combineByTime(g, min)]));
}

const median = (values: readonly number[]): number => {
  const v = [...values].sort((a, b) => a - b);
  const i = Math.floor(v.length / 2);
  return v.length % 2 ? v[i]! : (v[i - 1]! + v[i]!) / 2;
};

/**
 * Ritmo de consumo (bytes por ms) de uma sequência de medidas de espaço livre: o menor entre a
 * mediana dos trechos e o saldo do período. Um degrau (restauração, cópia grande) não mexe na
 * mediana; a limpeza que devolve o espaço zera o saldo. null = não está enchendo.
 */
function fillRate(marks: readonly Point[]): number | null {
  const rates: number[] = [];
  for (let i = 1; i < marks.length; i++) {
    rates.push((marks[i - 1]!.v - marks[i]!.v) / (marks[i]!.t - marks[i - 1]!.t));
  }
  if (!rates.length) return null;
  const [first, last] = [marks[0]!, marks[marks.length - 1]!];
  const rate = Math.min(median(rates), (first.v - last.v) / (last.t - first.t));
  return rate > 0 ? rate : null;
}

/** Espaço livre em cada hora das últimas `spanMs`; null se faltou coleta em alguma delas. */
function hourlyMarks(free: readonly Point[], spanMs: number, maxGapMs: number): Point[] | null {
  const end = free[free.length - 1]!.t;
  const marks: Point[] = [];
  for (let t = end - spanMs; t <= end; t += HOUR_MS) {
    const p = free.findLast((x) => x.t <= t);
    if (!p || t - p.t > maxGapMs) return null;
    marks.push(p);
  }
  return marks;
}

/** Menor espaço livre de cada bloco de 24 h até `end`; dia com poucas horas medidas fica de fora. */
function dailyLows(free: readonly Point[], end: number): Point[] {
  const out: Point[] = [];
  for (let i = TREND_BLOCKS - 1; i >= 0; i--) {
    const to = end - i * DAY_MS;
    const day = free.filter((p) => p.t > to - DAY_MS && p.t <= to);
    if (new Set(day.map((p) => Math.floor(p.t / HOUR_MS))).size < MIN_HOURS_PER_DAY) continue;
    // O instante é o do bloco: comparar dias inteiros, não a hora em que cada mínimo caiu.
    out.push({ t: to, v: min(day.map((p) => p.v)) });
  }
  return out;
}

const daysText = (ms: number) =>
  ms >= 2 * DAY_MS
    ? `${Math.round(ms / DAY_MS)} dias`
    : formatDuration(Math.max(MIN_MS, Math.round(ms / MIN_MS) * MIN_MS));

/**
 * DB-014 — Disco enchendo (T-148), por ponto de montagem do servidor do agente. Três sinais:
 * 1. pouco espaço agora: fração E tamanho livres abaixo do limite (os dois, para não alarmar em
 *    disco gigante), por `minDurationMs` seguidos;
 * 2. enche em 24 h no ritmo das últimas 6 h (HIGH);
 * 3. enche em 7 dias na tendência diária de uma semana inteira (MEDIUM).
 * O ritmo é resistente a degrau (`fillRate`), e o sinal 2 não vale enquanto o disco está dentro
 * do vaivém que já teve nos dias anteriores (cópia noturna que é apagada depois).
 */
export const db014 = defineRule({
  id: 'DB-014',
  version: 1,
  scope: 'host',
  // O node-mixin também exige 1 h para a projeção valer; aqui segura o fechamento.
  resolveAfter: { ms: HOUR_MS, cycle: 'fast' },
  title: 'Disco enchendo',
  dimension: 'capacidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['host_filesystem_available_bytes', 'host_filesystem_size_bytes'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'No servidor {server}, o disco {mount} tem {free} livres de {size} ({used} ocupado); {projection}.',
  recommendationTemplate:
    'Libere ou aumente o espaço de {mount} no servidor {server}. Comece pelo que mais cresceu: cópias de backup antigas, arquivos de log e temporários. Não apague à mão arquivos do banco (dados, WAL, redo ou log de transações): isso pode impedir o banco de abrir.',
  evaluate(ctx): RuleEvaluation {
    const p = ctx.params;
    const sizes = byMount(ctx.series('host_filesystem_size_bytes'));
    const frees = byMount(ctx.series('host_filesystem_available_bytes'));
    if (frees.size === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de espaço em disco do servidor na janela',
      };
    }
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    let openWithoutData = false;
    for (const [mount, all] of [...frees].sort(([a], [b]) => a.localeCompare(b))) {
      const size = sizes.get(mount) ?? [];
      const total = size[size.length - 1];
      const last = all[all.length - 1];
      if (!last || !total || total.v <= 0 || last.t < ctx.windowEnd - p.maxRecentAgeMs) {
        openWithoutData ||= ctx.isOpen(mount);
        continue;
      }
      measured++;
      // Disco aumentado ou trocado: só vale o que foi medido com o tamanho atual.
      const resizedAt = size.findLast((s) => s.v !== total.v)?.t ?? Number.NEGATIVE_INFINITY;
      const free = all.filter((x) => x.t > resizedAt);
      if (!free.length) free.push(last);
      const recent = free.filter((x) => x.t > last.t - p.forecastSpanMs);
      const maxGapMs = effectiveMaxGapMs(p.maxGapMs, collectionIntervalMs([], recent.slice(-20)));
      const below = (ratio: number, bytes: number) =>
        sustainedAtEnd(
          recent,
          (x) => x.v < ratio * total.v && x.v < bytes,
          p.minDurationMs,
          maxGapMs,
        );
      const ratio = last.v / total.v;

      const lows = dailyLows(free, last.t);
      const previous = lows.slice(0, -1);
      const usualLow = previous.length >= MIN_CYCLE_DAYS ? min(previous.map((x) => x.v)) : null;
      const beyondUsual =
        usualLow === null
          ? ratio < p.forecastNoHistoryFreeRatio
          : last.v < p.belowUsualRatio * usualLow;

      const marks = hourlyMarks(free, p.forecastSpanMs, maxGapMs);
      const fast = marks && beyondUsual ? fillRate(marks) : null;
      const fastFullMs = fast === null ? null : last.v / fast;
      const trendReady =
        lows.length > MIN_TREND_RATES &&
        lows[lows.length - 1]!.t - lows[0]!.t >= MIN_TREND_SPAN_DAYS * DAY_MS;
      const slow = trendReady ? fillRate(lows) : null;
      const slowFullMs = slow === null ? null : lows[lows.length - 1]!.v / slow;
      const canForecast = ratio < p.forecastMaxFreeRatio;
      const soon = canForecast && fastFullMs !== null && fastFullMs < p.highIfFullWithinMs;
      const thisWeek = canForecast && slowFullMs !== null && slowFullMs < p.mediumIfFullWithinMs;

      const critical = below(p.criticalFreeRatio, p.criticalFreeBytes);
      const high = below(p.highFreeRatio, p.highFreeBytes);
      const low = below(p.lowFreeRatio, p.lowFreeBytes);
      const held =
        ctx.isOpen(mount) &&
        last.v < p.resolveMargin * p.lowFreeRatio * total.v &&
        last.v < p.resolveMargin * p.lowFreeBytes;
      if (!critical && !high && !low && !soon && !thisWeek && !held) {
        cleared.push({
          subject: mount,
          reason: `${mount} com ${formatBytes(last.v)} livres (${formatPercent(ratio)}), sem previsão de encher em 7 dias`,
        });
        continue;
      }

      const forecast = soon
        ? { fullInMs: fastFullMs!, rate: fast!, basis: 'das últimas 6 h' }
        : slowFullMs !== null
          ? { fullInMs: slowFullMs, rate: slow!, basis: 'dos últimos dias' }
          : null;
      const usedAt = (x: Point): Point => ({ t: x.t, v: 1 - Math.min(x.v / total.v, 1) });
      const usedLimit = (r: number, bytes: number) => Math.max(1 - r, 1 - bytes / total.v);
      const onlyTrend = thisWeek && !soon && !low && !high && !critical;
      findings.push({
        subject: mount,
        severity: critical ? 'CRITICAL' : high || soon ? 'HIGH' : 'MEDIUM',
        vars: {
          server: ctx.server?.name ?? 'do agente',
          mount,
          free: formatBytes(last.v),
          size: formatBytes(total.v),
          used: formatPercent(1 - ratio),
          projection: forecast
            ? `no ritmo ${forecast.basis}, enche em cerca de ${daysText(forecast.fullInMs)}`
            : trendReady
              ? 'o uso não cresce de forma constante, sem previsão de encher'
              : 'ainda sem uma semana de histórico para prever quando enche',
        },
        evidence: [
          {
            kind: 'series',
            description: onlyTrend
              ? 'Parte ocupada do disco nos últimos dias.'
              : 'Parte ocupada do disco nas últimas 6 horas.',
            labels: { mount },
            points: thin(onlyTrend ? free : recent, 110).map(usedAt),
            values: {
              freeBytes: last.v,
              sizeBytes: total.v,
              freeRatio: ratio,
              lastAt: isoUtc(last.t),
              ...(forecast && {
                bytesPerDay: Math.round(forecast.rate * DAY_MS),
                fullInMs: Math.round(forecast.fullInMs),
              }),
              ...(usualLow !== null && { usualLowBytes: usualLow }),
              heldByHysteresis: held && !critical && !high && !low && !soon && !thisWeek,
            },
          },
          {
            kind: 'threshold',
            description:
              'Limites aplicados. O de ocupação já considera o tamanho do disco: em disco grande, só pesa quando sobra pouco em gigabytes.',
            values: {
              limitUsedRatio: usedLimit(p.lowFreeRatio, p.lowFreeBytes),
              limitHighUsedRatio: usedLimit(p.highFreeRatio, p.highFreeBytes),
              lowFreeRatio: p.lowFreeRatio,
              lowFreeBytes: p.lowFreeBytes,
              highFreeRatio: p.highFreeRatio,
              highFreeBytes: p.highFreeBytes,
              highIfFullWithinMs: p.highIfFullWithinMs,
              mediumIfFullWithinMs: p.mediumIfFullWithinMs,
            },
          },
        ],
      });
    }
    // Disco com problema aberto que parou de ser lido: não dá para dizer que está tudo certo.
    if (findings.length || (openWithoutData && measured > 0)) {
      return { status: 'triggered', findings, cleared };
    }
    if (measured === 0) {
      return { status: 'insufficient_data', reason: 'nenhum disco com coleta recente' };
    }
    return {
      status: 'ok',
      reason: `${measured} disco(s) com espaço e sem previsão de encher em 7 dias`,
    };
  },
});
