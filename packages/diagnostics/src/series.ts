import { engineSchema, metricNameSchema } from '@advisor/contracts';
import { z } from 'zod';
import type { EpochMs, Point, Series } from './types';

/**
 * Entrada do rule engine: séries já lidas (pelo telemetry, no futuro) e o fim da janela.
 * O engine não consulta o VictoriaMetrics; quem chama monta esta estrutura.
 */
export const evaluationInputSchema = z.object({
  instance: z.object({
    instanceId: z.string().min(1),
    engine: engineSchema,
    engineVersion: z.string().min(1).optional(),
    capabilities: z.array(z.string().min(1)).default([]),
  }),
  /** Servidor do agente; ausente = as regras de escopo `host` não rodam neste banco (T-148). */
  server: z.object({ name: z.string().min(1) }).optional(),
  /** Fim da janela de avaliação (epoch ms, UTC). Cada regra olha `windowMs` para trás. */
  windowEnd: z.number().int().nonnegative(),
  series: z.array(
    z.object({
      metric: metricNameSchema,
      labels: z.record(z.string(), z.string()).default({}),
      samples: z.array(z.object({ t: z.number().int().nonnegative(), v: z.number() })),
    }),
  ),
  /** Coletores que deveriam estar enviando dados (base da DB-010). */
  expectedCollectors: z
    .array(
      z.object({
        collector: z.string().min(1),
        intervalMs: z.number().int().positive(),
        cycle: z.enum(['fast', 'slow']).optional(),
        since: z.number().int().nonnegative().optional(),
      }),
    )
    .default([]),
  /** Buffer pendente do agente (heartbeat recente): amostra mais antiga ainda não enviada. */
  agentBacklogFrom: z.number().int().nonnegative().nullable().default(null),
});
export type EvaluationInput = z.input<typeof evaluationInputSchema>;
export type ParsedEvaluationInput = z.output<typeof evaluationInputSchema>;

/** Ordena por tempo e descarta repetidos no mesmo instante (fica o último informado). */
export function normalizePoints(samples: readonly Point[]): Point[] {
  const byTime = new Map<EpochMs, number>();
  for (const s of samples) if (Number.isFinite(s.v)) byTime.set(s.t, s.v);
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
}

export function sliceSeries(series: Series, start: EpochMs, end: EpochMs): Series {
  return { ...series, points: series.points.filter((p) => p.t >= start && p.t <= end) };
}

/** Une várias séries num ponto por instante, combinando os valores do mesmo `t`. */
export function combineByTime(
  series: readonly Series[],
  combine: (values: number[]) => number,
): Point[] {
  const byTime = new Map<EpochMs, number[]>();
  for (const s of series) {
    for (const p of s.points) {
      const list = byTime.get(p.t);
      if (list) list.push(p.v);
      else byTime.set(p.t, [p.v]);
    }
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, vs]) => ({ t, v: combine(vs) }));
}

export const sum = (vs: number[]): number => vs.reduce((a, b) => a + b, 0);
export const min = (vs: number[]): number => Math.min(...vs);

export interface Run {
  readonly start: EpochMs;
  readonly end: EpochMs;
  readonly durationMs: number;
  readonly points: readonly Point[];
}

/**
 * Trechos contínuos em que `predicate` vale. Um buraco maior que `maxGapMs`
 * entre duas amostras quebra o trecho: dado ausente nunca conta como violação.
 */
export function runs(
  points: readonly Point[],
  predicate: (p: Point) => boolean,
  maxGapMs: number,
): Run[] {
  const out: Run[] = [];
  let current: Point[] = [];
  const close = (): void => {
    const first = current[0];
    const last = current[current.length - 1];
    if (first && last) {
      out.push({ start: first.t, end: last.t, durationMs: last.t - first.t, points: current });
    }
    current = [];
  };
  for (const p of points) {
    const prev = current[current.length - 1];
    if (!predicate(p)) {
      close();
      continue;
    }
    if (prev && p.t - prev.t > maxGapMs) close();
    current.push(p);
  }
  close();
  return out;
}

/** O trecho mais longo; no empate, o mais recente. */
export function longestRun(list: readonly Run[]): Run | undefined {
  let best: Run | undefined;
  for (const r of list) if (!best || r.durationMs >= best.durationMs) best = r;
  return best;
}

/** Valor mais recente com `t` ≤ `at`. */
export function valueAt(points: readonly Point[], at: EpochMs): number | undefined {
  let found: number | undefined;
  for (const p of points) {
    if (p.t > at) break;
    found = p.v;
  }
  return found;
}

export function peak(points: readonly Point[]): number {
  return points.reduce((m, p) => Math.max(m, p.v), Number.NEGATIVE_INFINITY);
}

/** Duração legível em pt-BR (ex.: `45 s`, `3 min`, `1 h 5 min`). */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60)
    return seconds ? `${totalMinutes} min ${seconds} s` : `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

const DAY_MS = 24 * 60 * 60_000;
/** Como `formatDuration`, sem segundos e em dias a partir de dois (ex.: `9 dias`). */
export function formatSpan(ms: number): string {
  if (ms >= 2 * DAY_MS) return `${Math.floor(ms / DAY_MS)} dias`;
  return ms < 60_000 ? 'menos de 1 min' : formatDuration(Math.floor(ms / 60_000) * 60_000);
}

/** Proporção como porcentagem pt-BR com uma casa (ex.: `92,5%`). */
export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1).replace('.', ',')}%`;
}

export function isoUtc(t: EpochMs): string {
  return new Date(t).toISOString();
}

/**
 * Intervalo de coleta usado para escalar buracos e pisos: o maior intervalo configurado
 * entre os coletores esperados; sem coletor esperado, a mediana dos espaços entre as
 * amostras; sem duas amostras, 0.
 */
export function collectionIntervalMs(
  expected: readonly { readonly intervalMs: number; readonly cycle?: 'fast' | 'slow' }[],
  points: readonly Point[],
): number {
  // As regras que usam este intervalo leem métricas do ciclo rápido; o lento (≥ 5 min) só
  // conta quando não há coletor rápido esperado (T-110).
  const fast = expected.filter((c) => c.cycle !== 'slow');
  const pool = fast.length ? fast : expected;
  if (pool.length) return Math.max(...pool.map((c) => c.intervalMs));
  const gaps: number[] = [];
  for (let i = 1; i < points.length; i++) gaps.push(points[i]!.t - points[i - 1]!.t);
  if (!gaps.length) return 0;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor((gaps.length - 1) / 2)]!;
}

/** Maior intervalo entre os coletores do ciclo lento esperados (0 sem nenhum). */
export function slowIntervalMs(
  expected: readonly { readonly intervalMs: number; readonly cycle?: 'fast' | 'slow' }[],
): number {
  return Math.max(0, ...expected.filter((c) => c.cycle === 'slow').map((c) => c.intervalMs));
}

/** Buraco máximo efetivo: o parâmetro, ou 2 intervalos de coleta se for maior. */
export function effectiveMaxGapMs(maxGapMs: number, intervalMs: number): number {
  return Math.max(maxGapMs, 2 * intervalMs);
}

/** Maior sequência de amostras seguidas que satisfazem `predicate`. */
export function longestStreak(points: readonly Point[], predicate: (p: Point) => boolean): number {
  let best = 0;
  let current = 0;
  for (const p of points) {
    current = predicate(p) ? current + 1 : 0;
    if (current > best) best = current;
  }
  return best;
}

export interface CounterStep {
  /** Instante da amostra que fecha o intervalo. */
  readonly t: EpochMs;
  /** Início do intervalo (amostra anterior). */
  readonly from: EpochMs;
  /** Quanto o contador subiu no intervalo; após reset, o valor novo inteiro. */
  readonly increase: number;
}

/**
 * Aumentos de um contador entre amostras seguidas. Queda do valor é reset (reinício da
 * instância ou do contador): conta o valor novo, como o `increase` do Prometheus.
 */
export function counterSteps(points: readonly Point[]): CounterStep[] {
  const out: CounterStep[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    out.push({ t: cur.t, from: prev.t, increase: cur.v >= prev.v ? cur.v - prev.v : cur.v });
  }
  return out;
}

/** Tamanho legível em pt-BR, base 1024 (ex.: `512 MiB`, `1,5 GiB`). */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = Number.isInteger(v) ? String(v) : v.toFixed(1).replace('.', ',');
  return `${text} ${units[i]}`;
}

/** true se o trecho que termina na última amostra satisfaz `predicate` por `durationMs` ou mais. */
export function sustainedAtEnd(
  points: readonly Point[],
  predicate: (p: Point) => boolean,
  durationMs: number,
  maxGapMs: number,
): boolean {
  const last = points[points.length - 1];
  const run = runs(points, predicate, maxGapMs).at(-1);
  return run !== undefined && run.end === last?.t && run.durationMs >= durationMs;
}

/** No máximo `max` pontos espalhados por todo o período; a última amostra sempre fica. */
export function thin(points: readonly Point[], max: number): Point[] {
  const step = Math.ceil(points.length / max);
  return points.filter((_, i) => (points.length - 1 - i) % step === 0);
}
