import type {
  DatabaseEngine,
  DashboardRange,
  DashboardSeries,
  DashboardStat,
  InstanceDashboard,
  MetricName,
  MetricUnit,
} from '@advisor/contracts';

/**
 * Widgets padronizados (E10-06): formatação e montagem das opções do ECharts como funções puras,
 * testáveis sem navegador. Os dados vêm só da API do dashboard (MetricsQueryService, E10-02).
 * Sem amostra → "sem dado", nunca 0.
 */

export const RANGE_OPTIONS: { key: DashboardRange; label: string }[] = [
  { key: '15m', label: '15 min' },
  { key: '1h', label: '1 h' },
  { key: '6h', label: '6 h' },
  { key: '24h', label: '24 h' },
];

export const NO_DATA = 'sem dado';

const nf0 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? nf0.format(v) : nf1.format(v)} ${units[i]}`;
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${nf0.format(ms)} ms`;
  if (ms < 60_000) return `${nf1.format(ms / 1000)} s`;
  if (ms < 3_600_000) return `${nf1.format(ms / 60_000)} min`;
  return `${nf1.format(ms / 3_600_000)} h`;
}

/** Tempo ligado: "7 d 1 h" em vez de "169,2 h". */
export function formatUptime(ms: number): string {
  const min = Math.floor(ms / 60_000);
  const [d, h, m] = [Math.floor(min / 1440), Math.floor(min / 60) % 24, min % 60];
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return `${m} min`;
}

/** Valor com a unidade do catálogo, em pt-BR. */
export function formatValue(value: number | null, unit: MetricUnit): string {
  if (value === null || !Number.isFinite(value)) return NO_DATA;
  switch (unit) {
    case 'ratio':
      return `${nf1.format(value * 100)}%`;
    case 'bytes':
      return formatBytes(value);
    case 'ms':
      return formatDurationMs(value);
    case 'bool':
      return value === 1 ? 'sim' : 'não';
    default:
      return nf0.format(value);
  }
}

export interface Trend {
  direction: 'up' | 'down' | 'flat';
  /** Texto curto para leitor de tela e legenda (ex.: "+3 desde o início do intervalo"). */
  text: string;
}

/** Tendência = valor atual × primeiro valor da janela. null sem base de comparação. */
export function trendOf(stat: DashboardStat): Trend | null {
  if (stat.current === null || stat.first === null) return null;
  const delta = stat.current - stat.first;
  const direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  if (direction === 'flat') return { direction, text: 'estável no intervalo' };
  const abs =
    stat.unit === 'ratio'
      ? `${nf1.format(Math.abs(delta) * 100)} p.p.`
      : formatValue(Math.abs(delta), stat.unit);
  return { direction, text: `${delta > 0 ? '+' : '−'}${abs} desde o início do intervalo` };
}

/** Rótulos dos coletores do agente (`engine.area`); desconhecido aparece como veio. */
const COLLECTOR_AREAS: Record<string, string> = {
  instance: 'Instância',
  sessions: 'Sessões e conexões',
  locks: 'Locks e bloqueios',
  waits: 'Waits',
  deadlocks: 'Deadlocks',
  databases: 'Bancos',
  database_size: 'Tamanho dos bancos',
  stat_database: 'Estatísticas dos bancos',
  statements: 'Duração média das consultas',
  query_stats: 'Estatísticas por consulta',
  query_store: 'Duração das consultas (Query Store)',
  permissions: 'Permissões',
  table_stats: 'Estatísticas das tabelas',
  table_scans: 'Varreduras e uso de índices',
  missing_indexes: 'Índices ausentes sugeridos',
  index_usage: 'Uso dos índices',
  sysstat: 'Estatísticas da instância',
  con_sysstat: 'Estatísticas por contêiner',
  tablespaces: 'Tablespaces',
};

/** Só o nome legível; o técnico vai no `title`. Desconhecido aparece como veio. */
export function collectorName(collector: string): string {
  return COLLECTOR_AREAS[collector.split('.').slice(1).join('.')] ?? collector;
}

export function collectorLabel(collector: string): string {
  const area = collector.split('.').slice(1).join('.');
  return COLLECTOR_AREAS[area] ? `${COLLECTOR_AREAS[area]} (${collector})` : collector;
}

/** Classes de espera normalizadas pelo agente; desconhecida aparece como veio. */
const WAIT_CLASS_LABELS: Record<string, string> = {
  lock: 'Bloqueio (lock)',
  latch: 'Latches internos',
  buffer_latch: 'Latch de página',
  buffer_io: 'Disco: dados',
  other_disk_io: 'Disco: outros',
  tran_log_io: 'Disco: log',
  network_io: 'Rede e aplicação',
  cpu: 'CPU',
  worker_thread: 'Falta de threads',
  compilation: 'Compilação',
  transaction: 'Transações',
  parallelism: 'Paralelismo',
  memory: 'Memória',
  tracing: 'Trace',
  full_text_search: 'Busca textual',
  log_rate_governor: 'Limite do log',
  replication: 'Replicação',
  sql_clr: 'SQL CLR',
  mirroring: 'Espelhamento',
  preemptive: 'Chamadas ao SO',
  service_broker: 'Service Broker',
  other: 'Outras',
};
export function waitClassLabel(cls: string): string {
  return WAIT_CLASS_LABELS[cls] ?? cls;
}

export const NO_WAITS = 'Nenhuma espera no intervalo.';
/** Alguma espera maior que zero? (classe medida e zerada não conta) */
export function hasWaits(w: InstanceDashboard['waits']): boolean {
  return w.cells.some((c) => c[2] > 0) || w.top.some((t) => t.value > 0);
}

export const METRIC_LABELS: Record<MetricName, string> = {
  db_up: 'Disponibilidade',
  db_collector_up: 'Estado dos coletores',
  db_connections_total: 'Conexões abertas',
  db_connections_max: 'Limite de conexões',
  db_connections_usable_max: 'Limite utilizável de conexões',
  db_active_sessions: 'Sessões ativas',
  db_blocked_sessions: 'Sessões bloqueadas',
  db_deadlocks_total: 'Deadlocks',
  db_transactions_total: 'Transações',
  db_database_size_bytes: 'Tamanho dos bancos',
  db_cache_hit_ratio: 'Acerto de cache',
  db_query_duration_ms: 'Duração das consultas',
  db_wait_duration_ms: 'Waits',
  db_cpu_usage_ratio: 'CPU',
  db_io_read_bytes_total: 'Leitura em disco',
  db_io_write_bytes_total: 'Escrita em disco',
  db_table_stats_modified_rows: 'Linhas modificadas desde as estatísticas',
  db_table_live_rows: 'Linhas por tabela',
  db_table_stats_age_ms: 'Idade das estatísticas',
  db_table_seq_scans_total: 'Varreduras sequenciais',
  db_table_seq_rows_read_total: 'Linhas lidas em varredura',
  db_table_index_scans_total: 'Buscas por índice',
  db_table_unused_indexes: 'Índices sem uso',
  db_table_missing_index_uses_total: 'Usos de índices ausentes',
  db_table_missing_index_impact_ratio: 'Ganho estimado de índice ausente',
  db_statement_executions: 'Execuções por consulta',
  db_statement_duration_ms: 'Duração por consulta',
  db_statement_cpu_ms: 'CPU por consulta',
  db_statement_logical_reads: 'Leituras lógicas por consulta',
  db_tablespace_used_ratio: 'Uso das tablespaces',
  db_tablespace_used_bytes: 'Espaço usado nas tablespaces',
  // Servidor do agente (escopo host, T-121).
  host_cpu_usage_ratio: 'CPU do servidor',
  host_cpu_iowait_ratio: 'Espera por E/S (iowait)',
  host_load1: 'Carga (1 min)',
  host_cpu_count: 'CPUs',
  host_memory_total_bytes: 'Memória total',
  host_memory_available_bytes: 'Memória disponível',
  host_swap_total_bytes: 'Swap total',
  host_swap_used_bytes: 'Swap em uso',
  host_filesystem_size_bytes: 'Tamanho do sistema de arquivos',
  host_filesystem_available_bytes: 'Espaço disponível',
  host_disk_read_bytes_total: 'Leitura do disco',
  host_disk_written_bytes_total: 'Escrita no disco',
  host_disk_busy_ms_total: 'Tempo ocupado do disco',
  host_network_received_bytes_total: 'Rede recebida',
  host_network_sent_bytes_total: 'Rede enviada',
  host_uptime_ms: 'Tempo ligado',
};

/** Texto da cobertura: quantas métricas do catálogo chegaram, para a engine deste banco. */
export function coverageText(c: InstanceDashboard['coverage']): string {
  if (!c.expected.length) return 'Nenhuma métrica prevista para esta engine.';
  return `${c.received.length} de ${c.expected.length} métricas recebidas no intervalo (${nf0.format(c.ratio * 100)}%).`;
}

/** Capacidade de conexões: texto honesto para limite 0 (SQL Server sem limite) e sem dado. */
export function connectionCapacityText(d: InstanceDashboard): string {
  const max = d.stats.connectionsUsableMax.current;
  const open = d.stats.connections.current;
  if (open === null && max === null) return NO_DATA;
  if (max === 0) return 'sem limite configurado na instância';
  if (max === null)
    return `${formatValue(open, 'connections')} abertas; limite ainda não informado`;
  return `${formatValue(open, 'connections')} de ${formatValue(max, 'connections')} utilizáveis`;
}

/** Cores do tema (D-13), lidas das variáveis CSS no navegador; padrão para testes e SSR. */
export interface ChartTheme {
  text: string;
  muted: string;
  grid: string;
  surface: string;
  series: string[];
  heat: [string, string];
}

export const DEFAULT_THEME: ChartTheme = {
  text: '#ededef',
  muted: '#8b8b95',
  grid: '#222228',
  surface: '#111114',
  series: ['#ff8a3d', '#ff6b6b', '#ffc46b', '#4ade80'],
  heat: ['#17171b', '#ff8a3d'],
};

export function readTheme(el: Element | null): ChartTheme {
  if (!el || typeof getComputedStyle !== 'function') return DEFAULT_THEME;
  const css = getComputedStyle(el);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    text: v('--color-text', DEFAULT_THEME.text),
    muted: v('--color-text-subtle', DEFAULT_THEME.muted),
    grid: v('--color-border', DEFAULT_THEME.grid),
    surface: v('--color-surface-2', DEFAULT_THEME.surface),
    series: [
      v('--color-accent', DEFAULT_THEME.series[0]!),
      v('--color-danger', DEFAULT_THEME.series[1]!),
      v('--color-accent-2', DEFAULT_THEME.series[2]!),
      v('--color-success', DEFAULT_THEME.series[3]!),
    ],
    heat: [
      v('--color-surface-2', DEFAULT_THEME.heat[0]),
      v('--color-accent', DEFAULT_THEME.heat[1]),
    ],
  };
}

const timeFmt = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
export const formatTime = (ms: number) => timeFmt.format(new Date(ms));

/**
 * Ponto com valor entre dois buracos: sem marcador, a linha não desenha nada (coleta a cada 60 s
 * na janela de 15 min, com intervalos de 15 s, deixa 3 buracos para cada ponto).
 */
export function hasIsolatedPoints(points: readonly (readonly [number, number | null])[]): boolean {
  return points.some(
    (p, i) =>
      p[1] !== null &&
      (points[i - 1]?.[1] ?? null) === null &&
      (points[i + 1]?.[1] ?? null) === null,
  );
}

const HTML: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
/** Texto vindo do agente dentro de dica de gráfico escrita em HTML. */
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML[c]!);

const stampFmt = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export const formatStamp = (ms: number) => stampFmt.format(new Date(ms));

/** Divisões redondas em base 1024 (500 MB, 1 GB), com umas 5 linhas até o maior valor. */
export function bytesAxis(max: number): { interval: number; max: number } | null {
  if (!Number.isFinite(max) || max <= 0) return null;
  const raw = Math.max(1, max / 5);
  const unit = 1024 ** Math.floor(Math.log(raw) / Math.log(1024));
  const nice = [1, 2, 5, 10, 20, 50, 100, 200, 256, 512, 1024].find((n) => n * unit >= raw)!;
  const interval = nice * unit;
  return { interval, max: interval * Math.ceil(max / interval) };
}

/** Contagens só têm valor inteiro: o eixo não pode dividir em 0,2 (vira "0 0 1 1"). */
const INTEGER_UNITS: readonly MetricUnit[] = ['count', 'sessions', 'connections'];

/** Opção do ECharts para série temporal (linhas). Buracos de coleta ficam como buracos. */
export function timeSeriesOption(series: readonly DashboardSeries[], theme: ChartTheme) {
  const unit = series[0]?.unit ?? 'count';
  const top = Math.max(0, ...series.flatMap((s) => s.points.map(([, v]) => v ?? 0)));
  const scale = unit === 'bytes' ? bytesAxis(top) : null;
  return {
    animation: false,
    color: theme.series,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    grid: { left: 64, right: 16, top: 32, bottom: 28 },
    legend: { top: 0, textStyle: { color: theme.muted }, icon: 'roundRect' },
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        label: { formatter: (p: { value: unknown }) => formatStamp(Number(p.value)) },
      },
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      valueFormatter: (v: unknown) => formatValue(typeof v === 'number' ? v : null, unit),
    },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: theme.grid } },
      axisLabel: { color: theme.muted, formatter: (v: number) => formatTime(v) },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      ...(scale ?? {}),
      ...(INTEGER_UNITS.includes(unit) ? { minInterval: 1 } : {}),
      axisLabel: { color: theme.muted, formatter: (v: number) => formatValue(v, unit) },
      splitLine: { lineStyle: { color: theme.grid } },
    },
    series: series.map((s) => ({
      name: s.label,
      type: 'line',
      // Buraco continua buraco (sem ligar pontos); ponto isolado aparece como marcador.
      showSymbol: hasIsolatedPoints(s.points),
      symbolSize: 4,
      connectNulls: false,
      step: false,
      data: s.points,
    })),
  };
}

/** Opção do ECharts para o mapa de calor de waits (ms de espera por segundo, por classe). */
export function waitHeatmapOption(waits: InstanceDashboard['waits'], theme: ChartTheme) {
  const max = waits.cells.reduce((m, c) => Math.max(m, c[2]), 0);
  return {
    animation: false,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    grid: { left: 124, right: 16, top: 8, bottom: 56 },
    tooltip: {
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (p: { value: [number, number, number] }) =>
        `${escapeHtml(waitClassLabel(waits.classes[p.value[1]] ?? ''))} · ${formatTime(waits.buckets[p.value[0]] ?? 0)}<br/>` +
        `${nf1.format(p.value[2])} ms de espera por segundo`,
    },
    xAxis: {
      type: 'category',
      data: waits.buckets.map((b) => formatTime(b)),
      axisLabel: { color: theme.muted },
      axisLine: { lineStyle: { color: theme.grid } },
      splitArea: { show: false },
    },
    yAxis: {
      type: 'category',
      data: waits.classes.map(waitClassLabel),
      axisLabel: { color: theme.muted, width: 112, overflow: 'truncate' },
      axisLine: { lineStyle: { color: theme.grid } },
    },
    visualMap: {
      min: 0,
      max: max > 0 ? max : 1,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemHeight: 120,
      textStyle: { color: theme.muted },
      inRange: { color: theme.heat },
      formatter: (v: number) => `${nf0.format(v)} ms/s`,
    },
    series: [{ name: 'Waits', type: 'heatmap', data: waits.cells, progressive: 0 }],
  };
}

/** Linhas de um top N com a proporção da barra relativa ao maior valor. */
export function topNRows(items: readonly { label: string; value: number }[]) {
  const max = items.reduce((m, i) => Math.max(m, i.value), 0);
  return items.map((i) => ({ ...i, share: max > 0 ? i.value / max : 0 }));
}

/** Resumo em texto de uma série (alternativa acessível ao gráfico). */
export function seriesSummary(s: DashboardSeries): string {
  const values = s.points.map(([, v]) => v).filter((v): v is number => v !== null);
  if (!values.length) return `${s.label}: ${NO_DATA} no intervalo.`;
  const max = Math.max(...values);
  const last = values[values.length - 1]!;
  return `${s.label}: último ${formatValue(last, s.unit)}, máximo ${formatValue(max, s.unit)}.`;
}

/** Nome da engine como o cliente conhece (nunca o valor cru da API). */
export const ENGINE_LABELS: Record<DatabaseEngine, string> = {
  sqlserver: 'SQL Server',
  postgresql: 'PostgreSQL',
  oracle: 'Oracle',
};

/** O que é o limite na conta de uso de conexões, sem o nome interno da métrica. */
export const CONNECTION_USAGE_NOTE =
  'Conexões abertas sobre o limite que um login comum consegue usar.';
