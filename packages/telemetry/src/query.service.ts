import { ErrorCodes, getMetricDefinition, isMetricName, type MetricName } from '@advisor/contracts';
import { AppError, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';

/**
 * Leitura do VictoriaMetrics (E10-02, API_CONTRACTS §4). Ninguém monta MetricsQL fora daqui:
 * quem chama passa uma consulta estruturada e o serviço injeta `organization_id` e
 * `instance_id`, depois de confirmar pelo PostgreSQL (RLS) que o banco é da organização.
 */

/** Série crua como o VictoriaMetrics guarda (sem interpolação nem lookback). */
export interface RawSeries {
  readonly metric: MetricName;
  /** Rótulos da série, sem `__name__`, `organization_id` e `agent_id`. */
  readonly labels: Readonly<Record<string, string>>;
  readonly samples: readonly { readonly t: number; readonly v: number }[];
}

/** Linha do `/api/v1/export` (JSON lines). */
export interface VmExportLine {
  metric: Record<string, string>;
  values: number[];
  timestamps: number[];
}

export interface MetricsReader {
  /** `selector` é um seletor de série MetricsQL já montado pelo MetricsQueryService. */
  exportRaw(selector: string, startMs: number, endMs: number): Promise<VmExportLine[]>;
  /** Última amostra crua de cada passo, nos instantes startMs, startMs + stepMs… até endMs. */
  sampleLast(
    selector: string,
    startMs: number,
    endMs: number,
    stepMs: number,
  ): Promise<VmExportLine[]>;
}

/**
 * Exporta as amostras cruas pelo `/api/v1/export`. O rule engine precisa das amostras como foram
 * coletadas: `query_range` interpola e usa lookback, o que esconderia buracos de coleta.
 */
export class VictoriaMetricsReader implements MetricsReader {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 15_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async exportRaw(selector: string, startMs: number, endMs: number): Promise<VmExportLine[]> {
    const params = new URLSearchParams({
      'match[]': selector,
      start: (startMs / 1000).toFixed(3),
      end: (endMs / 1000).toFixed(3),
    });
    const res = await this.fetchImpl(
      `${this.baseUrl.replace(/\/+$/, '')}/api/v1/export?${params.toString()}`,
      { signal: AbortSignal.timeout(this.timeoutMs) },
    );
    if (!res.ok) throw new Error(`VictoriaMetrics recusou a exportação (HTTP ${res.status})`);
    const text = await res.text();
    return text
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as VmExportLine);
  }

  /**
   * Janelas longas: `last_over_time` devolve uma amostra que existiu, não uma média nem um valor
   * interpolado; passo sem amostra fica sem ponto.
   */
  async sampleLast(
    selector: string,
    startMs: number,
    endMs: number,
    stepMs: number,
  ): Promise<VmExportLine[]> {
    const params = new URLSearchParams({
      query: `last_over_time(${selector}[${stepMs}ms]) keep_metric_names`,
      start: (startMs / 1000).toFixed(3),
      end: (endMs / 1000).toFixed(3),
      step: `${stepMs}ms`,
    });
    const res = await this.fetchImpl(
      `${this.baseUrl.replace(/\/+$/, '')}/api/v1/query_range?${params.toString()}`,
      { signal: AbortSignal.timeout(this.timeoutMs) },
    );
    if (!res.ok) throw new Error(`VictoriaMetrics recusou a consulta (HTTP ${res.status})`);
    const body = (await res.json()) as {
      data: { result: { metric: Record<string, string>; values: [number, string][] }[] };
    };
    return body.data.result.map((r) => ({
      metric: r.metric,
      timestamps: r.values.map(([t]) => Math.round(t * 1000)),
      values: r.values.map(([, v]) => Number(v)),
    }));
  }
}

/** Testes: séries em memória, filtradas pelo seletor como o VictoriaMetrics faria. */
export class MemoryMetricsReader implements MetricsReader {
  readonly selectors: string[] = [];
  constructor(public lines: VmExportLine[] = []) {}

  async exportRaw(selector: string, startMs: number, endMs: number): Promise<VmExportLine[]> {
    this.selectors.push(selector);
    const names = /__name__=~"([^"]+)"/.exec(selector)?.[1]?.split('|') ?? [];
    const equals = [...selector.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!] as const);
    return this.lines
      .filter((l) => names.includes(l.metric.__name__ ?? ''))
      .filter((l) => equals.every(([k, v]) => l.metric[k] === v))
      .map((l) => {
        const keep = l.timestamps.map((t, i) => [t, l.values[i]!] as const);
        const inRange = keep.filter(([t]) => t >= startMs && t <= endMs);
        return {
          metric: l.metric,
          timestamps: inRange.map(([t]) => t),
          values: inRange.map(([, v]) => v),
        };
      })
      .filter((l) => l.timestamps.length > 0);
  }

  async sampleLast(
    selector: string,
    startMs: number,
    endMs: number,
    stepMs: number,
  ): Promise<VmExportLine[]> {
    const lines = await this.exportRaw(selector, startMs - stepMs + 1, endMs);
    return lines.map((l) => {
      const last = new Map<number, number>();
      l.timestamps.forEach((t, i) =>
        last.set(startMs + Math.ceil((t - startMs) / stepMs) * stepMs, l.values[i]!),
      );
      const kept = [...last].filter(([t]) => t <= endMs);
      return { metric: l.metric, timestamps: kept.map(([t]) => t), values: kept.map(([, v]) => v) };
    });
  }
}

export interface MetricsScope {
  readonly orgId: string;
  readonly instanceId: string;
}

/** Escopo das métricas do servidor (T-121): a máquina de um agente, sem banco. */
export interface HostMetricsScope {
  readonly orgId: string;
  readonly agentId: string;
}

export interface RawSeriesQuery {
  readonly metrics: readonly MetricName[];
  readonly startMs: number;
  readonly endMs: number;
}

/** Com passo, o custo não cresce com a janela: vale a retenção inteira e o período anterior. */
const MAX_SAMPLED_RANGE_MS = 62 * 24 * 60 * 60_000;
const MAX_SAMPLED_POINTS = 2000;

export interface SampledSeriesQuery extends RawSeriesQuery {
  readonly stepMs: number;
}

export interface MetricsQueryServiceDeps {
  pool: pg.Pool;
  reader: MetricsReader;
  /** Maior janela aceita numa consulta (padrão: 24 h). */
  maxRangeMs?: number;
}

const HIDDEN_LABELS = new Set(['__name__', 'organization_id', 'agent_id']);

export class MetricsQueryService {
  private readonly maxRangeMs: number;

  constructor(private readonly deps: MetricsQueryServiceDeps) {
    this.maxRangeMs = deps.maxRangeMs ?? 24 * 60 * 60 * 1000;
  }

  /** Seletor com os rótulos de tenant sempre presentes. Valores já validados (UUID e catálogo). */
  static selector(scope: MetricsScope, metrics: readonly MetricName[]): string {
    return `{__name__=~"${metrics.join('|')}",organization_id="${scope.orgId}",instance_id="${scope.instanceId}"}`;
  }

  /** Seletor das métricas do servidor: organização e agente sempre presentes. */
  static hostSelector(scope: HostMetricsScope, metrics: readonly MetricName[]): string {
    return `{__name__=~"${metrics.join('|')}",organization_id="${scope.orgId}",agent_id="${scope.agentId}"}`;
  }

  private checkQuery(
    query: RawSeriesQuery & { stepMs?: number },
    scope: 'instance' | 'host',
  ): MetricName[] {
    const metrics = [...new Set(query.metrics)];
    if (
      !metrics.length ||
      !metrics.every((m) => isMetricName(m) && getMetricDefinition(m)?.scope === scope)
    ) {
      throw new AppError('internal', 'METRICS_QUERY_INVALID', 'Métrica fora do catálogo.');
    }
    const range = query.endMs - query.startMs;
    const { stepMs } = query;
    const max = stepMs === undefined ? this.maxRangeMs : MAX_SAMPLED_RANGE_MS;
    const badStep =
      stepMs !== undefined &&
      (!Number.isInteger(stepMs) || stepMs < 1000 || range / stepMs > MAX_SAMPLED_POINTS);
    if (!Number.isFinite(range) || range < 0 || range > max || badStep) {
      throw new AppError('internal', 'METRICS_QUERY_INVALID', 'Janela de consulta inválida.');
    }
    return metrics;
  }

  private toRaw(
    lines: readonly VmExportLine[],
    metrics: readonly MetricName[],
    query: RawSeriesQuery,
    inScope: (metric: Record<string, string>) => boolean,
  ): RawSeries[] {
    const out: RawSeries[] = [];
    for (const line of lines) {
      const name = line.metric.__name__ ?? '';
      // Defesa extra: descarta qualquer série que não seja exatamente do escopo pedido.
      if (!inScope(line.metric) || !isMetricName(name) || !metrics.includes(name)) continue;
      const labels: Record<string, string> = {};
      for (const [k, v] of Object.entries(line.metric)) if (!HIDDEN_LABELS.has(k)) labels[k] = v;
      const samples = line.timestamps
        .map((t, i) => ({ t, v: line.values[i]! }))
        .filter((s) => Number.isFinite(s.v) && s.t >= query.startMs && s.t <= query.endMs);
      out.push({ metric: name, labels, samples });
    }
    return out;
  }

  /**
   * Métricas do servidor de um agente (T-121). O agente precisa ser da organização (RLS; revogado
   * vale, para ver o histórico): sem isso, nenhuma consulta ao VictoriaMetrics.
   */
  hostRawSeries(scope: HostMetricsScope, query: RawSeriesQuery): Promise<RawSeries[]> {
    return this.readHost(scope, query);
  }

  /** Mesma conferência de acesso, com a última amostra de cada passo (7 e 30 dias). */
  hostSampledSeries(scope: HostMetricsScope, query: SampledSeriesQuery): Promise<RawSeries[]> {
    return this.readHost(scope, query);
  }

  private fetchLines(selector: string, q: RawSeriesQuery & { stepMs?: number }) {
    return q.stepMs === undefined
      ? this.deps.reader.exportRaw(selector, q.startMs, q.endMs)
      : this.deps.reader.sampleLast(selector, q.startMs, q.endMs, q.stepMs);
  }

  private async readHost(
    scope: HostMetricsScope,
    query: RawSeriesQuery & { stepMs?: number },
  ): Promise<RawSeries[]> {
    if (!isUuid(scope.orgId) || !isUuid(scope.agentId)) {
      throw new AppError('internal', 'METRICS_SCOPE_INVALID', 'Escopo de métricas inválido.');
    }
    const metrics = this.checkQuery(query, 'host');
    const found = await withTenant(this.deps.pool, { orgId: scope.orgId }, async ({ client }) => {
      const { rows } = await client.query('SELECT id FROM agents WHERE id = $1', [scope.agentId]);
      return rows.length > 0;
    });
    if (!found) throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Agente não encontrado.');
    const lines = await this.fetchLines(MetricsQueryService.hostSelector(scope, metrics), query);
    return this.toRaw(
      lines,
      metrics,
      query,
      (m) =>
        m.organization_id === scope.orgId && m.agent_id === scope.agentId && !('instance_id' in m),
    );
  }

  rawSeries(scope: MetricsScope, query: RawSeriesQuery): Promise<RawSeries[]> {
    return this.readInstance(scope, query);
  }

  /** Mesma conferência de acesso, com a última amostra de cada passo (7 e 30 dias). */
  sampledSeries(scope: MetricsScope, query: SampledSeriesQuery): Promise<RawSeries[]> {
    return this.readInstance(scope, query);
  }

  private async readInstance(
    scope: MetricsScope,
    query: RawSeriesQuery & { stepMs?: number },
  ): Promise<RawSeries[]> {
    if (!isUuid(scope.orgId) || !isUuid(scope.instanceId)) {
      throw new AppError('internal', 'METRICS_SCOPE_INVALID', 'Escopo de métricas inválido.');
    }
    const metrics = this.checkQuery(query, 'instance');

    // O banco precisa ser da organização (RLS): sem isso, nenhuma consulta ao VictoriaMetrics.
    const found = await withTenant(this.deps.pool, { orgId: scope.orgId }, async ({ client }) => {
      const { rows } = await client.query(
        'SELECT id FROM database_instances WHERE id = $1 AND deleted_at IS NULL',
        [scope.instanceId],
      );
      return rows.length > 0;
    });
    if (!found) {
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Banco não encontrado.');
    }

    const lines = await this.fetchLines(MetricsQueryService.selector(scope, metrics), query);
    return this.toRaw(
      lines,
      metrics,
      query,
      (m) => m.organization_id === scope.orgId && m.instance_id === scope.instanceId,
    );
  }
}
