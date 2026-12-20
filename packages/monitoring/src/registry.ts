/**
 * Registro mínimo de métricas no formato de exposição do Prometheus (texto 0.0.4), que o
 * VictoriaMetrics importa em /api/v1/import/prometheus (DECISIONS T-26).
 *
 * Proteções de cardinalidade embutidas (o VM é compartilhado e não isola nada — ARCHITECTURE I-08):
 * - rótulos com nome de identificador (orgId, userId, requestId…) são recusados na definição;
 * - cada métrica tem um teto de séries; o excedente é descartado e contado em
 *   `advisor_metrics_dropped_samples_total`, nunca vira série nova.
 */

export type Labels = Readonly<Record<string, string>>;

/** Nomes de rótulo proibidos: identificadores geram uma série por entidade (cardinalidade alta). */
const FORBIDDEN_LABEL = /(^|_)(id|ids)$|^(org|organization|user|tenant|request|session|job)_?id$/i;
const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export const DEFAULT_MAX_SERIES = 500;

/** Faixas de duração (segundos) adequadas a requisições HTTP e jobs curtos. */
export const DEFAULT_DURATION_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

export class MetricDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetricDefinitionError';
  }
}

interface MetricOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
  maxSeries?: number;
}

export interface HistogramOptions extends MetricOptions {
  buckets?: readonly number[];
}

type MetricType = 'counter' | 'gauge' | 'histogram';

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function escapeHelp(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function formatNumber(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
}

function renderLabels(pairs: readonly (readonly [string, string])[]): string {
  if (pairs.length === 0) return '';
  return `{${pairs.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`;
}

abstract class Metric<S> {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  protected readonly series = new Map<string, { labels: [string, string][]; state: S }>();
  private readonly maxSeries: number;

  constructor(
    protected readonly registry: MetricsRegistry,
    readonly type: MetricType,
    opts: MetricOptions,
  ) {
    if (!NAME.test(opts.name)) throw new MetricDefinitionError(`nome inválido: ${opts.name}`);
    const labelNames = opts.labelNames ?? [];
    for (const l of labelNames) {
      if (!LABEL_NAME.test(l) || l.startsWith('__')) {
        throw new MetricDefinitionError(`rótulo inválido em ${opts.name}: ${l}`);
      }
      if (FORBIDDEN_LABEL.test(l)) {
        throw new MetricDefinitionError(
          `rótulo proibido em ${opts.name}: ${l} (identificadores geram cardinalidade alta)`,
        );
      }
      if (l === 'le' || l === 'job' || l === 'instance') {
        throw new MetricDefinitionError(`rótulo reservado em ${opts.name}: ${l}`);
      }
    }
    this.name = opts.name;
    this.help = opts.help;
    this.labelNames = labelNames;
    this.maxSeries = opts.maxSeries ?? DEFAULT_MAX_SERIES;
  }

  /** Estado da série com esses rótulos; `undefined` se o teto de séries foi atingido. */
  protected seriesFor(labels: Labels | undefined, init: () => S): S | undefined {
    const given = labels ?? {};
    for (const k of Object.keys(given)) {
      if (!this.labelNames.includes(k)) {
        throw new MetricDefinitionError(`rótulo não declarado em ${this.name}: ${k}`);
      }
    }
    const pairs = this.labelNames.map((k): [string, string] => [k, given[k] ?? '']);
    const key = pairs.map(([, v]) => v).join('\u0000');
    const found = this.series.get(key);
    if (found) return found.state;
    if (this.series.size >= this.maxSeries) {
      this.registry.recordDropped(this.name);
      return undefined;
    }
    const state = init();
    this.series.set(key, { labels: pairs, state });
    return state;
  }

  /** Apaga todas as séries (gauges amostrados a cada coleta). */
  reset(): void {
    this.series.clear();
  }

  render(): string[] {
    const lines = [
      `# HELP ${this.name} ${escapeHelp(this.help)}`,
      `# TYPE ${this.name} ${this.type}`,
    ];
    for (const { labels, state } of this.series.values())
      lines.push(...this.renderSeries(labels, state));
    return lines;
  }

  protected abstract renderSeries(labels: [string, string][], state: S): string[];
}

export class Counter extends Metric<{ value: number }> {
  inc(labels?: Labels, by = 1): void {
    if (!(by >= 0)) throw new RangeError(`${this.name}: contador só aumenta`);
    const s = this.seriesFor(labels, () => ({ value: 0 }));
    if (s) s.value += by;
  }

  get(labels?: Labels): number {
    return this.peek(labels)?.value ?? 0;
  }

  private peek(labels?: Labels) {
    const key = this.labelNames.map((k) => labels?.[k] ?? '').join('\u0000');
    return this.series.get(key)?.state;
  }

  protected renderSeries(labels: [string, string][], s: { value: number }): string[] {
    return [`${this.name}${renderLabels(labels)} ${formatNumber(s.value)}`];
  }
}

export class Gauge extends Metric<{ value: number }> {
  set(value: number, labels?: Labels): void {
    const s = this.seriesFor(labels, () => ({ value: 0 }));
    if (s) s.value = value;
  }

  inc(labels?: Labels, by = 1): void {
    const s = this.seriesFor(labels, () => ({ value: 0 }));
    if (s) s.value += by;
  }

  dec(labels?: Labels, by = 1): void {
    this.inc(labels, -by);
  }

  get(labels?: Labels): number | undefined {
    const key = this.labelNames.map((k) => labels?.[k] ?? '').join('\u0000');
    return this.series.get(key)?.state.value;
  }

  protected renderSeries(labels: [string, string][], s: { value: number }): string[] {
    return [`${this.name}${renderLabels(labels)} ${formatNumber(s.value)}`];
  }
}

interface HistogramState {
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric<HistogramState> {
  readonly buckets: readonly number[];

  constructor(registry: MetricsRegistry, opts: HistogramOptions) {
    super(registry, 'histogram', opts);
    const buckets = [...(opts.buckets ?? DEFAULT_DURATION_BUCKETS)];
    if (buckets.length === 0 || buckets.some((b, i) => i > 0 && b <= buckets[i - 1]!)) {
      throw new MetricDefinitionError(`${opts.name}: buckets devem ser crescentes e não vazios`);
    }
    this.buckets = buckets;
  }

  observe(value: number, labels?: Labels): void {
    if (!Number.isFinite(value) || value < 0) return;
    const s = this.seriesFor(labels, () => ({
      counts: this.buckets.map(() => 0),
      sum: 0,
      count: 0,
    }));
    if (!s) return;
    for (let i = 0; i < this.buckets.length; i++) if (value <= this.buckets[i]!) s.counts[i]!++;
    s.sum += value;
    s.count++;
  }

  /** Inicia um cronômetro; a função devolvida registra a duração em segundos. */
  startTimer(): (labels?: Labels) => number {
    const start = process.hrtime.bigint();
    return (labels) => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      this.observe(seconds, labels);
      return seconds;
    };
  }

  protected renderSeries(labels: [string, string][], s: HistogramState): string[] {
    const lines = this.buckets.map(
      (b, i) =>
        `${this.name}_bucket${renderLabels([...labels, ['le', formatNumber(b)]])} ${s.counts[i]}`,
    );
    lines.push(`${this.name}_bucket${renderLabels([...labels, ['le', '+Inf']])} ${s.count}`);
    lines.push(`${this.name}_sum${renderLabels(labels)} ${formatNumber(s.sum)}`);
    lines.push(`${this.name}_count${renderLabels(labels)} ${s.count}`);
    return lines;
  }
}

interface RenderableMetric {
  readonly name: string;
  render(): string[];
}

/** Função chamada antes de cada coleta (ex.: ler o backlog das filas). */
export type Collector = () => void | Promise<void>;

export interface CollectorErrorHandler {
  (err: unknown): void;
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, RenderableMetric>();
  private readonly collectors: Collector[] = [];
  private readonly dropped: Counter;

  constructor() {
    this.dropped = this.counter({
      name: 'advisor_metrics_dropped_samples_total',
      help: 'Amostras descartadas porque a métrica atingiu o teto de séries (proteção de cardinalidade).',
      labelNames: ['metric'],
    });
  }

  counter(opts: MetricOptions): Counter {
    return this.add(new Counter(this, 'counter', opts));
  }

  gauge(opts: MetricOptions): Gauge {
    return this.add(new Gauge(this, 'gauge', opts));
  }

  histogram(opts: HistogramOptions): Histogram {
    return this.add(new Histogram(this, opts));
  }

  addCollector(collector: Collector): void {
    this.collectors.push(collector);
  }

  /** @internal */
  recordDropped(metric: string): void {
    if (metric !== this.dropped.name) this.dropped.inc({ metric });
  }

  /**
   * Roda os coletores e devolve o texto no formato Prometheus. Um coletor com erro não impede
   * os demais nem a coleta: o erro vai para `onCollectorError`.
   */
  async collect(onCollectorError?: CollectorErrorHandler): Promise<string> {
    for (const c of this.collectors) {
      try {
        await c();
      } catch (err) {
        onCollectorError?.(err);
      }
    }
    return this.render();
  }

  /** Texto no formato Prometheus, sem rodar coletores. */
  render(): string {
    const lines: string[] = [];
    for (const m of this.metrics.values()) lines.push(...m.render());
    return `${lines.join('\n')}\n`;
  }

  private add<M extends RenderableMetric>(metric: M): M {
    if (this.metrics.has(metric.name)) {
      throw new MetricDefinitionError(`métrica duplicada: ${metric.name}`);
    }
    this.metrics.set(metric.name, metric);
    return metric;
  }
}
