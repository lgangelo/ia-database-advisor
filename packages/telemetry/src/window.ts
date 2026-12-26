import type { MetricName } from '@advisor/contracts';
import type { Buckets } from './dashboard';
import type { RawSeries, RawSeriesQuery } from './query.service';

const DAY_MS = 24 * 60 * 60_000;
/** Amostras por ponto do gráfico nas janelas longas. */
export const SAMPLES_PER_BUCKET = 12;
/** O VictoriaMetrics ainda pode ajustar os últimos 30 s de uma consulta com passo. */
const SETTLE_MS = 60_000;

export interface WindowReader {
  raw(q: RawSeriesQuery): Promise<RawSeries[]>;
  /** Última amostra de cada passo (`last_over_time`): sem interpolação. */
  sampled(q: RawSeriesQuery & { stepMs: number }): Promise<RawSeries[]>;
}

/** 7 e 30 dias: ler toda amostra crua seria pesado demais (30 dias a cada 60 s = 43 mil por série). */
export const isLongWindow = (b: Buckets) => b.stepMs * b.count > DAY_MS;

const keyOf = (s: RawSeries) =>
  `${s.metric}|${JSON.stringify(Object.entries(s.labels).sort(([a], [c]) => a.localeCompare(c)))}`;

/**
 * Amostras de uma janela do painel. Até 24 h, as amostras cruas. Acima disso, a última amostra de
 * cada `stepMs / 12` e, no fim, as cruas, para o valor atual ter o horário real. As métricas de
 * `exact` precisam de todas as amostras (somas por consulta, falhas de coleta): valem as últimas 24 h.
 */
export async function readWindow(
  read: WindowReader,
  metrics: readonly MetricName[],
  exact: readonly MetricName[],
  b: Buckets,
  nowMs: number,
): Promise<RawSeries[]> {
  if (!isLongWindow(b)) {
    // O primeiro ponto do contador precisa da amostra anterior ao início: um passo a mais.
    return read.raw({ metrics, startMs: b.startMs - b.stepMs, endMs: b.endMs });
  }
  const stepMs = b.stepMs / SAMPLES_PER_BUCKET;
  const cut = Math.floor((nowMs - SETTLE_MS) / stepMs) * stepMs;
  const sampled = metrics.filter((m) => !exact.includes(m));
  const [old, tail, full] = await Promise.all([
    read.sampled({ metrics: sampled, startMs: b.startMs, endMs: cut, stepMs }),
    read.raw({ metrics: sampled, startMs: cut, endMs: nowMs }),
    exact.length ? read.raw({ metrics: exact, startMs: nowMs - DAY_MS, endMs: nowMs }) : [],
  ]);
  const byKey = new Map<string, RawSeries>();
  for (const s of old) {
    // O passo `t` traz a última amostra de (t − passo, t]: pertence ao ponto que termina em t.
    byKey.set(keyOf(s), { ...s, samples: s.samples.map(({ t, v }) => ({ t: t - 1, v })) });
  }
  for (const s of tail) {
    const prev = byKey.get(keyOf(s));
    const samples = s.samples.filter((p) => p.t > cut);
    byKey.set(keyOf(s), prev ? { ...prev, samples: [...prev.samples, ...samples] } : s);
  }
  return [...byKey.values(), ...full];
}
