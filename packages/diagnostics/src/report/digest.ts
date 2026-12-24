import { collectorIntervalMs, type MetricName } from '@advisor/contracts';
import type { RawSeries } from '@advisor/telemetry';

/**
 * Resumo das métricas de um período longo (laudo técnico, T-114), montado em fatias de até 24 h
 * (o limite do MetricsQueryService): cada fatia é lida, somada aqui e descartada. Por isso a
 * memória não cresce com o período. As fatias chegam em ordem e sem sobreposição.
 */

/** Métricas lidas em todas as fatias. As demais do catálogo só na última (presença, T-114). */
export const REPORT_CORE_METRICS: readonly MetricName[] = [
  'db_up',
  'db_collector_up',
  'db_connections_total',
  'db_connections_usable_max',
  'db_database_size_bytes',
  'db_tablespace_used_ratio',
];

/** Mesmo limite de silêncio da DB-010: max(3 intervalos, 5 min). */
const MISSED_INTERVALS = 3;
const MIN_SILENCE_MS = 5 * 60_000;
export const silenceLimitMs = (intervalMs: number) =>
  Math.max(MISSED_INTERVALS * intervalMs, MIN_SILENCE_MS);

export interface Gap {
  startMs: number;
  endMs: number;
}

/** Lacunas de uma sequência de horários: buraco maior que `limitMs` vira lacuna inteira. */
export class GapTracker {
  private last: number | null = null;
  private first: number | null = null;
  readonly gaps: Gap[] = [];
  samples = 0;

  constructor(
    private readonly fromMs: number,
    private readonly limitMs: number,
  ) {}

  /** Horários em ordem; repetidos (ou anteriores ao último) são ignorados. */
  add(t: number): void {
    if (t < this.fromMs) return;
    if (this.last !== null && t <= this.last) return;
    const prev = this.last ?? this.fromMs;
    if (t - prev > this.limitMs) this.gaps.push({ startMs: prev, endMs: t });
    this.first ??= t;
    this.last = t;
    this.samples++;
  }

  get firstSampleMs(): number | null {
    return this.first;
  }

  get lastSampleMs(): number | null {
    return this.last;
  }

  /** Fecha no fim do período e devolve a fração coberta e as lacunas. */
  finish(endMs: number): { coveredRatio: number | null; gaps: Gap[] } {
    const gaps = [...this.gaps];
    const prev = this.last ?? this.fromMs;
    if (endMs - prev > this.limitMs) gaps.push({ startMs: prev, endMs });
    const span = endMs - this.fromMs;
    if (span <= 0) return { coveredRatio: null, gaps };
    const missing = gaps.reduce((s, g) => s + (g.endMs - g.startMs), 0);
    return { coveredRatio: Math.max(0, Math.min(1, 1 - missing / span)), gaps };
  }
}

interface Point {
  t: number;
  v: number;
}

export interface DigestOptions {
  /** Início do período observado (período pedido ou cadastro do banco, o mais tarde). */
  fromMs: number;
  endMs: number;
  /** `collection_interval_seconds` do banco (padrão do agente já aplicado). */
  intervalSeconds: number;
  /** Coletores que o último heartbeat informa para este banco (fora os desligados). */
  expectedCollectors: readonly string[];
}

export class MetricsDigest {
  readonly collectors = new Map<string, GapTracker>();
  readonly instance: GapTracker;
  readonly present = new Set<MetricName>();
  private readonly fastLimit: number;
  // db_up
  upSamples = 0;
  upCount = 0;
  downMs = 0;
  lastDownAt: number | null = null;
  private prevUp: Point | null = null;
  // capacidade
  readonly sizes = new Map<string, { first: Point; last: Point }>();
  readonly tablespaces = new Map<string, Point>();
  connPeak: Point | null = null;
  usableMax: number | null = null;

  constructor(private readonly opts: DigestOptions) {
    this.fastLimit = silenceLimitMs(opts.intervalSeconds * 1000);
    this.instance = new GapTracker(opts.fromMs, this.fastLimit);
    for (const c of opts.expectedCollectors) this.collectorTracker(c);
  }

  private collectorTracker(collector: string): GapTracker {
    let t = this.collectors.get(collector);
    if (!t) {
      const { intervalMs } = collectorIntervalMs(collector, this.opts.intervalSeconds);
      t = new GapTracker(this.opts.fromMs, silenceLimitMs(intervalMs));
      this.collectors.set(collector, t);
    }
    return t;
  }

  /** Soma uma fatia (séries do MetricsQueryService) ao resumo. */
  add(chunk: readonly RawSeries[]): void {
    const fastTimes: number[] = [];
    const connByT = new Map<number, number>();
    for (const s of chunk) {
      const samples = [...s.samples]
        .filter((p) => p.t >= this.opts.fromMs && p.t <= this.opts.endMs)
        .sort((a, b) => a.t - b.t);
      if (!samples.length) continue;
      this.present.add(s.metric as MetricName);
      switch (s.metric) {
        case 'db_collector_up': {
          const collector = s.labels.collector ?? 'desconhecido';
          const tracker = this.collectorTracker(collector);
          for (const p of samples) tracker.add(p.t);
          if (collectorIntervalMs(collector, this.opts.intervalSeconds).cycle === 'fast') {
            for (const p of samples) fastTimes.push(p.t);
          }
          break;
        }
        case 'db_up':
          for (const p of samples) this.addUp(p);
          break;
        case 'db_connections_total':
          for (const p of samples) connByT.set(p.t, (connByT.get(p.t) ?? 0) + p.v);
          break;
        case 'db_connections_usable_max':
          for (const p of samples) this.usableMax = Math.max(this.usableMax ?? 0, p.v);
          break;
        case 'db_database_size_bytes': {
          const key = s.labels.database ?? '(instância)';
          const cur = this.sizes.get(key);
          const first = samples[0]!;
          const last = samples.at(-1)!;
          this.sizes.set(key, {
            first: cur && cur.first.t <= first.t ? cur.first : first,
            last: cur && cur.last.t >= last.t ? cur.last : last,
          });
          break;
        }
        case 'db_tablespace_used_ratio': {
          if (s.labels.contents !== 'permanent' || !s.labels.tablespace) break;
          const key = `${s.labels.database ?? '(instância)'}:${s.labels.tablespace}`;
          const last = samples.at(-1)!;
          const cur = this.tablespaces.get(key);
          if (!cur || cur.t <= last.t) this.tablespaces.set(key, last);
          break;
        }
      }
    }
    fastTimes.sort((a, b) => a - b);
    for (const t of fastTimes) this.instance.add(t);
    for (const [t, v] of connByT) {
      if (!this.connPeak || v > this.connPeak.v) this.connPeak = { t, v };
    }
  }

  /** Cada verificação vale até a próxima, limitada ao silêncio (buraco não conta como queda). */
  private addUp(p: Point): void {
    if (this.prevUp && p.t <= this.prevUp.t) return;
    this.closeUp(p.t);
    this.upSamples++;
    if (p.v === 1) this.upCount++;
    else this.lastDownAt = p.t;
    this.prevUp = p;
  }

  private closeUp(untilMs: number): void {
    if (this.prevUp && this.prevUp.v !== 1) {
      this.downMs += Math.min(untilMs - this.prevUp.t, this.fastLimit);
    }
  }

  /** Fecha a última verificação no fim do período (chamar uma vez, depois da última fatia). */
  finishAvailability(): void {
    this.closeUp(this.opts.endMs);
    this.prevUp = this.prevUp ? { t: this.opts.endMs, v: this.prevUp.v } : null;
  }
}
