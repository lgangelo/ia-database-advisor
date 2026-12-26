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
  { key: '7d', label: '7 dias' },
  { key: '30d', label: '30 dias' },
];

export const NO_DATA = 'sem dado';

const nf0 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });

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

/**
 * Tamanhos num eixo ajustado: casas decimais bastantes para as marcas não saírem todas iguais
 * (2 TB, 2 TB, 2 TB).
 */
export function bytesFormatter(min: number, max: number): (v: number) => string {
  const power = max > 0 ? Math.min(5, Math.floor(Math.log(max) / Math.log(1024))) : 0;
  const step = (max - min) / 5 / 1024 ** power;
  const digits = step > 0 ? Math.min(3, Math.max(0, Math.ceil(-Math.log10(step)))) : 1;
  const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: digits });
  const unit = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][power]!;
  return (v) => `${nf.format(v / 1024 ** power)} ${unit}`;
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
      // 99,96% não é 100%: perto do teto, mostra duas casas, sempre para baixo.
      if (value < 1 && value >= 0.9995) return `${nf2.format(Math.floor(value * 1e4) / 100)}%`;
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
  // Diferença menor que uma casa da tela: "−0 p.p." com seta de alerta não informa nada.
  if (/^[0,]+\D*$/.test(abs)) return { direction: 'flat', text: 'estável no intervalo' };
  return { direction, text: `${delta > 0 ? '+' : '−'}${abs} desde o início do intervalo` };
}

/** Rótulos dos coletores do agente (`engine.area`); desconhecido aparece como veio. */
const COLLECTOR_AREAS: Record<string, string> = {
  instance: 'Instância',
  sessions: 'Sessões e conexões',
  locks: 'Bloqueios (locks)',
  waits: 'Esperas (waits)',
  deadlocks: 'Conflitos (deadlocks)',
  databases: 'Bancos',
  database_size: 'Tamanho dos bancos',
  stat_database: 'Estatísticas dos bancos',
  statements: 'Duração média das consultas',
  query_stats: 'Estatísticas por consulta',
  query_store: 'Duração das consultas (Query Store)',
  permissions: 'Permissões',
  table_stats: 'Estatísticas das tabelas',
  table_scans: 'Leituras completas e uso de índices',
  missing_indexes: 'Índices ausentes sugeridos',
  backups: 'Backup dos bancos',
  rman: 'Backup (RMAN)',
  standby: 'Banco de reserva (DR)',
  routines: 'Rotinas agendadas',
  index_usage: 'Uso dos índices',
  sysstat: 'Estatísticas da instância',
  con_sysstat: 'Estatísticas por contêiner',
  tablespaces: 'Tablespaces',
  performance: 'Movimento e cache',
  system: 'CPU e memória',
  transaction_log: 'Log de transações',
  volumes: 'Espaço nos discos',
};

/** Só o nome legível; o técnico vai no `title`. Desconhecido aparece como veio. */
export function collectorName(collector: string): string {
  return COLLECTOR_AREAS[collector.split('.').slice(1).join('.')] ?? collector;
}

/** Nome legível e o técnico ao lado: "Esperas (sqlserver.waits)", sem repetir o termo. */
export function collectorLabel(collector: string): string {
  const name = COLLECTOR_AREAS[collector.split('.').slice(1).join('.')];
  return name ? `${name.replace(/ \([^)]*\)$/, '')} (${collector})` : collector;
}

export const collectorsFailingText = (n: number): string =>
  `Coleta incompleta: ${n} ${n === 1 ? 'coletor' : 'coletores'} com falha`;

/** Classes de espera normalizadas pelo agente; desconhecida aparece como veio. */
const WAIT_CLASS_LABELS: Record<string, string> = {
  lock: 'Bloqueio (lock)',
  latch: 'Travas internas (latches)',
  buffer_latch: 'Travas de página (latches)',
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
  tracing: 'Rastreamento (trace)',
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
  db_collector_up: 'Situação dos coletores',
  db_connections_total: 'Conexões abertas',
  db_connections_max: 'Limite de conexões',
  db_connections_usable_max: 'Limite utilizável de conexões',
  db_active_sessions: 'Sessões ativas',
  db_blocked_sessions: 'Sessões bloqueadas',
  db_deadlocks_total: 'Conflitos (deadlocks)',
  db_transactions_total: 'Transações',
  db_database_size_bytes: 'Tamanho dos bancos',
  db_database_state: 'Situação dos bancos',
  db_cache_hit_ratio: 'Leituras pela memória (cache)',
  db_query_duration_ms: 'Duração das consultas',
  db_wait_duration_ms: 'Esperas (waits)',
  db_cpu_usage_ratio: 'CPU',
  db_io_read_bytes_total: 'Leitura em disco',
  db_io_write_bytes_total: 'Escrita em disco',
  db_io_reads_total: 'Operações de leitura em disco',
  db_io_writes_total: 'Operações de escrita em disco',
  db_io_read_stall_ms_total: 'Espera por leitura em disco',
  db_io_write_stall_ms_total: 'Espera por escrita em disco',
  db_batch_requests_total: 'Comandos recebidos',
  db_page_life_expectancy_ms: 'Vida útil da página na memória',
  db_log_used_ratio: 'Uso do log de transações',
  db_log_reuse_wait: 'Motivo de o log não ser reaproveitado',
  db_server_memory_total_bytes: 'Memória do servidor',
  db_server_memory_available_bytes: 'Memória livre no servidor',
  db_volume_size_bytes: 'Tamanho dos discos dos bancos',
  db_volume_available_bytes: 'Espaço livre nos discos dos bancos',
  db_table_stats_modified_rows: 'Linhas modificadas desde as estatísticas',
  db_table_live_rows: 'Linhas por tabela',
  db_table_stats_age_ms: 'Idade das estatísticas',
  db_table_seq_scans_total: 'Leituras completas de tabela (varreduras)',
  db_table_seq_rows_read_total: 'Linhas lidas em leituras completas',
  db_table_index_scans_total: 'Buscas por índice',
  db_table_unused_indexes: 'Índices sem uso',
  db_table_missing_index_uses_total: 'Usos de índices ausentes',
  db_table_missing_index_impact_ratio: 'Ganho estimado de índice ausente',
  db_statement_executions: 'Execuções por consulta',
  db_statement_duration_ms: 'Duração por consulta',
  db_statement_cpu_ms: 'CPU por consulta',
  db_statement_logical_reads: 'Leituras lógicas por consulta',
  db_backup_recorded: 'Backup registrado',
  db_backup_age_ms: 'Tempo desde o último backup',
  db_backup_log_age_ms: 'Tempo desde o último backup do log',
  db_backup_interval_ms: 'Intervalo esperado do backup',
  db_backup_last_run_ok: 'Última execução do backup deu certo',
  db_backup_kind_age_ms: 'Tempo desde o último backup, por tipo',
  db_backup_kind_duration_ms: 'Duração do backup, por tipo',
  db_backup_kind_interval_ms: 'Intervalo observado do backup, por tipo',
  db_backup_failures: 'Backups com erro em 24 h',
  db_standby_count: 'Bancos de reserva',
  db_standby_lag_ms: 'Defasagem do banco de reserva',
  db_standby_sync_age_ms: 'Tempo desde o último log recebido na reserva',
  db_standby_interval_ms: 'Intervalo observado do envio à reserva',
  db_standby_planned_delay_ms: 'Atraso combinado do banco de reserva',
  db_standby_destination_ok: 'Envio ao banco de reserva funcionando',
  db_routine_count: 'Rotinas agendadas',
  db_routine_state: 'Situação da rotina',
  db_routine_last_run_age_ms: 'Tempo desde a última execução da rotina',
  db_routine_last_run_ok: 'Última execução da rotina deu certo',
  db_routine_duration_ms: 'Duração da rotina',
  db_routine_next_run_ms: 'Tempo até a próxima execução da rotina',
  db_routine_delay_ms: 'Atraso da rotina',
  db_routine_interval_ms: 'Intervalo da rotina',
  db_routine_failures: 'Falhas da rotina em 24 h',
  db_tablespace_used_ratio: 'Uso das tablespaces',
  db_tablespace_used_bytes: 'Espaço usado nas tablespaces',
  // Servidor do agente (escopo host, T-121).
  host_cpu_usage_ratio: 'CPU do servidor',
  host_cpu_iowait_ratio: 'Espera por disco (iowait)',
  host_load1: 'Carga (1 min)',
  host_cpu_count: 'CPUs',
  host_memory_total_bytes: 'Memória total',
  host_memory_available_bytes: 'Memória disponível',
  host_swap_total_bytes: 'Memória em disco (swap) total',
  host_swap_used_bytes: 'Memória em disco (swap) em uso',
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
  if (!c.expected.length) return 'Nenhuma métrica prevista para este tipo de banco.';
  return `${c.received.length} de ${c.expected.length} métricas recebidas no intervalo (${nf0.format(c.ratio * 100)}%).`;
}

/** Capacidade de conexões: texto honesto para limite 0 (SQL Server sem limite) e sem dado. */
export function connectionCapacityText(d: InstanceDashboard): string {
  const max = d.stats.connectionsUsableMax.current;
  const open = d.stats.connections.current;
  if (open === null && max === null) return NO_DATA;
  if (max === 0) return 'sem limite configurado no banco';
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
  danger: string;
  warning: string;
  success: string;
  heat: [string, string];
}

export const DEFAULT_THEME: ChartTheme = {
  text: '#ededef',
  muted: '#8b8b95',
  grid: '#222228',
  surface: '#111114',
  // As mesmas de tokens.css, validadas para daltonismo no fundo escuro nesta ordem.
  series: ['#3987e5', '#199e70', '#9085e9', '#a8478c'],
  danger: '#ff6b6b',
  warning: '#facc15',
  success: '#4ade80',
  heat: ['#17171b', '#3987e5'],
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
      v('--chart-1', DEFAULT_THEME.series[0]!),
      v('--chart-2', DEFAULT_THEME.series[1]!),
      v('--chart-3', DEFAULT_THEME.series[2]!),
      v('--chart-4', DEFAULT_THEME.series[3]!),
    ],
    danger: v('--color-danger', DEFAULT_THEME.danger),
    warning: v('--color-warning', DEFAULT_THEME.warning),
    success: v('--color-success', DEFAULT_THEME.success),
    heat: [v('--color-surface-2', DEFAULT_THEME.heat[0]), v('--chart-1', DEFAULT_THEME.heat[1])],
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

const roundUp = (v: number, unit: MetricUnit) =>
  unit === 'ratio' ? Math.min(1, Math.ceil(v * 20) / 20) : Math.ceil(v);

const dayFmt = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });
/** Rótulo do eixo: hora até 24 h; acima disso, o dia (a hora sozinha não diz qual dia). */
export const axisTime = (spanMs: number) => (ms: number) =>
  spanMs > 26 * 3_600_000 ? dayFmt.format(new Date(ms)) : formatTime(ms);

/** Contagem por segundo: "0,4/s", "120/s". */
export const formatPerSecond = (v: number | null) =>
  v === null || !Number.isFinite(v)
    ? NO_DATA
    : `${v > 0 && v < 0.1 ? '< 0,1' : (v < 100 ? nf1 : nf0).format(v)}/s`;

export interface ChartLimit {
  value: number;
  label: string;
  /** Cor de situação da linha; sem ela, a cor do texto. */
  tone?: 'warning' | 'danger';
}

export interface ChartOptions {
  /** Mesma medida no período anterior: linha tracejada e apagada, atrás. */
  previous?: readonly DashboardSeries[];
  /** Faixas de problema; com título, a dica diz qual problema estava aberto naquele instante. */
  marks?: readonly { startMs: number; endMs: number; serious: boolean; title?: string }[];
  /** Linhas de limite com nome e valor, em ordem crescente. */
  limits?: readonly ChartLimit[];
  /** Mostra todos os limites, mesmo os muito acima das medidas. */
  keepLimits?: boolean;
  /** Troca o formato padrão da unidade. */
  format?: (v: number) => string;
  /** Início do eixo do tempo, quando não há medida antes disso (ver `dataStart`). */
  from?: number | null | undefined;
  /** Divisões do eixo escolhidas por quem conhece a medida (15 min, 1 h). */
  axis?: { interval: number; max: number };
  /** Valores já são por segundo. */
  perSecond?: boolean;
  bars?: boolean;
  /** Áreas empilhadas: só para partes que somam um total. */
  stack?: boolean;
  /** Sem a legenda do gráfico, quando os números já vêm numa tabela embaixo. */
  noLegend?: boolean;
  /** Eixo ajustado aos valores (razão sempre perto de 100%, tamanho que muda pouco). */
  zoom?: boolean;
}

/** Limite ou total: referência para as outras linhas, e não mais uma medida. */
const LIMIT_KEYS: readonly string[] = ['usable_max', 'total', 'cpu_count', 'cpus'];
export const isLimitSeries = (s: DashboardSeries) => LIMIT_KEYS.includes(s.key);

/** Texto de um valor do gráfico, com a unidade e as trocas pedidas nas opções. */
export const chartFormatter =
  (unit: MetricUnit, opts: ChartOptions = {}) =>
  (v: number | null): string => {
    if (opts.format && v !== null) return opts.format(v);
    if (!opts.perSecond) return formatValue(v, unit);
    if (unit !== 'bytes') return formatPerSecond(v);
    return v === null ? NO_DATA : `${formatBytes(v)}/s`;
  };

/** Último, menor e maior valor do gráfico. `now` só quando o ponto é curto o bastante para isso. */
export function seriesStats(s: DashboardSeries): { now?: number; min: number; max: number } | null {
  const values = s.points.flatMap(([, v]) => (v === null ? [] : [v]));
  if (!values.length) return null;
  const stepMs = s.points.length > 1 ? s.points[1]![0] - s.points[0]![0] : 0;
  return {
    ...(stepMs <= 3_600_000 ? { now: values[values.length - 1]! } : {}),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

/**
 * Onde o eixo do tempo começa quando boa parte do período é de antes da primeira medida (banco
 * recém-conectado): sem isto o gráfico é um ponto no canto. null = mostra o período inteiro.
 */
export function dataStart(
  range: { startMs: number; endMs: number; stepMs: number },
  lists: readonly (readonly DashboardSeries[])[],
): { firstMs: number; from: number } | null {
  let firstMs = Infinity;
  for (const s of lists.flat())
    for (const [t, v] of s.points)
      if (v !== null) {
        firstMs = Math.min(firstMs, t);
        break;
      }
  const span = range.endMs - range.startMs;
  if (!Number.isFinite(firstMs) || firstMs - range.startMs < span / 4) return null;
  // Pelo menos dez pontos de largura, para duas medidas não ocuparem o gráfico todo.
  return { firstMs, from: Math.min(firstMs, range.endMs - 10 * range.stepMs) };
}

/** Rótulos do eixo com as casas que a escala pede: "0,1% 0,1% 0,1%" não diz nada. */
export function axisDigits(span: number): number {
  if (!(span > 0)) return 0;
  return Math.min(4, Math.max(0, -Math.floor(Math.log10(span / 5))));
}

/** Problemas sobrepostos viram trechos lado a lado, com a cor do mais grave: somar as faixas sujava o gráfico. */
export function mergeMarks(marks: NonNullable<ChartOptions['marks']>) {
  const cuts = [...new Set(marks.flatMap((m) => [m.startMs, m.endMs]))].sort((a, b) => a - b);
  const out: { startMs: number; endMs: number; serious: boolean }[] = [];
  cuts.slice(0, -1).forEach((startMs, i) => {
    const endMs = cuts[i + 1]!;
    const over = marks.filter((m) => m.startMs < endMs && m.endMs > startMs);
    if (!over.length) return;
    const serious = over.some((m) => m.serious);
    const last = out[out.length - 1];
    if (last && last.endMs === startMs && last.serious === serious) last.endMs = endMs;
    else out.push({ startMs, endMs, serious });
  });
  // Problema de um instante só não tem trecho: fica como veio.
  for (const m of marks) if (m.startMs === m.endMs) out.push({ ...m });
  return out;
}

const fade = (color: string, alpha: string) =>
  /^#[0-9a-f]{6}$/i.test(color) ? `${color}${alpha}` : color;

interface TooltipRow {
  marker?: unknown;
  seriesName?: string;
  value?: unknown;
}

/** Dica do gráfico: instante, valor de cada linha e os problemas abertos naquele momento. */
export function chartTooltip(
  params: TooltipRow | readonly TooltipRow[],
  show: (v: number | null) => string,
  marks: ChartOptions['marks'],
  stepMs: number,
): string {
  const rows = Array.isArray(params) ? (params as readonly TooltipRow[]) : [params as TooltipRow];
  const at = Number((rows[0]?.value as unknown[] | undefined)?.[0]);
  const lines = rows.map((p) => {
    const v = (p.value as unknown[] | undefined)?.[1];
    return `${typeof p.marker === 'string' ? p.marker : ''}${escapeHtml(p.seriesName ?? '')}: <strong>${escapeHtml(show(typeof v === 'number' ? v : null))}</strong>`;
  });
  const problems = (marks ?? [])
    .filter((m) => m.title && m.startMs < at + Math.max(stepMs, 1) && m.endMs >= at)
    .map((m) => `Problema: ${escapeHtml(m.title!)}`);
  return [escapeHtml(formatStamp(at)), ...lines, ...problems].join('<br/>');
}

const axisNumber = (unit: MetricUnit, span: number) => {
  const scale = unit === 'ratio' ? 100 : 1;
  const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: axisDigits(span * scale) });
  return (v: number | null) => `${nf.format((v ?? 0) * scale)}${unit === 'ratio' ? '%' : '/s'}`;
};

/** Opção do ECharts para série temporal (linhas). Buracos de coleta ficam como buracos. */
export function timeSeriesOption(
  series: readonly DashboardSeries[],
  theme: ChartTheme,
  opts: ChartOptions = {},
) {
  const unit = series[0]?.unit ?? 'count';
  const top = opts.stack
    ? Math.max(
        0,
        ...(series[0]?.points ?? []).map((_, i) =>
          series.reduce((sum, s) => sum + (s.points[i]?.[1] ?? 0), 0),
        ),
      )
    : Math.max(0, ...series.flatMap((s) => s.points.map(([, v]) => v ?? 0)));
  const previous = opts.previous ?? [];
  const highest = Math.max(top, ...previous.flatMap((s) => s.points.map(([, v]) => v ?? 0)));
  const scale = unit === 'bytes' && !opts.zoom ? bytesAxis(highest) : null;
  const xs = series[0]?.points ?? [];
  const startMs = opts.from ?? xs[0]?.[0] ?? 0;
  const spanMs = xs.length ? xs[xs.length - 1]![0] - startMs : 0;
  const show = chartFormatter(unit, opts);
  const drawn = series.flatMap((s) => s.points.map(([, v]) => v)).filter((v) => v !== null);
  const axis =
    unit === 'bytes' && opts.zoom && drawn.length
      ? bytesFormatter(Math.min(...drawn), highest)
      : !opts.format && (unit === 'ratio' || (opts.perSecond && unit !== 'bytes'))
        ? axisNumber(
            unit,
            opts.zoom && drawn.length ? highest - Math.min(...drawn) || highest : highest,
          )
        : show;
  const stepMs = xs.length > 1 ? xs[1]![0] - xs[0]![0] : 0;
  // Limite muito acima das medidas achataria a linha: só o primeiro aparece sempre.
  const limits = (opts.limits ?? []).filter(
    (l, i) => i === 0 || opts.keepLimits || l.value <= highest * 1.5,
  );
  const topLimit = Math.max(0, ...limits.map((l) => l.value));
  const markLine = limits.length
    ? {
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: theme.text, type: [6, 4], width: 1.5 },
          label: {
            // O que passou do limite costuma estar no fim da linha: o nome fica no começo.
            position: opts.keepLimits ? 'insideStartTop' : 'insideEndTop',
            color: theme.text,
            formatter: '{b}',
          },
          data: limits.map((l) => ({
            yAxis: l.value,
            name: `${l.label}: ${show(l.value)}`,
            ...(l.tone ? { lineStyle: { color: theme[l.tone] } } : {}),
          })),
        },
      }
    : {};
  // Faixa mais fina que isso não se vê no gráfico.
  const minMark = spanMs / 150;
  const markArea = opts.marks?.length
    ? {
        markArea: {
          silent: true,
          data: mergeMarks(opts.marks).map((m) => [
            {
              xAxis: Math.max(m.startMs, startMs),
              itemStyle: { color: m.serious ? theme.danger : theme.warning, opacity: 0.1 },
            },
            { xAxis: Math.max(m.endMs, m.startMs + minMark) },
          ]),
        },
      }
    : {};
  // A cor segue a posição entre as medidas; limite e total não gastam cor.
  let next = 0;
  const colors = series.map((s) =>
    isLimitSeries(s)
      ? theme.muted
      : opts.stack && s.key === 'other'
        ? theme.muted
        : theme.series[next++ % theme.series.length]!,
  );
  const legend = !opts.noLegend && series.length + previous.length > 1;
  return {
    animation: false,
    color: theme.series,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    grid: { left: 64, right: 16, top: legend ? 32 : 12, bottom: 28 },
    legend: {
      show: legend,
      top: 0,
      itemWidth: 14,
      itemHeight: 4,
      textStyle: { color: theme.muted },
      icon: 'roundRect',
    },
    tooltip: {
      trigger: 'axis',
      className: 'chart-tooltip',
      axisPointer: {
        label: { formatter: (p: { value: unknown }) => formatStamp(Number(p.value)) },
      },
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (p: TooltipRow | TooltipRow[]) => chartTooltip(p, show, opts.marks, stepMs),
    },
    xAxis: {
      type: 'time',
      min: opts.from ?? null,
      axisLine: { lineStyle: { color: theme.grid } },
      axisLabel: { color: theme.muted, hideOverlap: true, formatter: axisTime(spanMs) },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      // Explícitos: ao atualizar, o ECharts manteria o valor da opção anterior.
      max: null as number | null,
      interval: null as number | null,
      minInterval: 0,
      ...(opts.zoom ? { scale: true, ...(unit === 'ratio' ? { max: 1 } : {}) } : { min: 0 }),
      ...(scale ?? {}),
      // O ECharts não conta a linha de limite na escala: sem isto ela some acima do gráfico.
      ...(topLimit > highest ? { max: roundUp(topLimit * 1.15, unit) } : {}),
      ...(opts.axis ?? {}),
      ...(INTEGER_UNITS.includes(unit) && !opts.perSecond && !opts.format
        ? { minInterval: 1 }
        : {}),
      axisLabel: { color: theme.muted, formatter: (v: number) => axis(v) },
      splitLine: { lineStyle: { color: theme.grid } },
    },
    series: [
      ...previous.map((s) => ({
        name: s.label,
        type: 'line',
        showSymbol: false,
        connectNulls: false,
        color: theme.muted,
        lineStyle: { type: 'dashed', width: 1.5, opacity: 0.7 },
        data: s.points,
      })),
      ...series.map((s, i) => ({
        name: s.label,
        ...(i === 0 ? { ...markArea, ...markLine } : {}),
        type: opts.bars ? 'bar' : 'line',
        color: colors[i],
        lineStyle: isLimitSeries(s)
          ? { type: 'dashed', width: 1.5 }
          : { width: opts.stack ? 1.5 : 2 },
        ...(opts.stack ? { stack: 'total' } : {}),
        // Área só com o eixo no zero; com o eixo ajustado, o tamanho dela enganaria.
        ...(opts.bars || opts.zoom || isLimitSeries(s)
          ? {}
          : {
              areaStyle: {
                color: opts.stack
                  ? fade(colors[i]!, '99')
                  : {
                      type: 'linear',
                      x: 0,
                      y: 0,
                      x2: 0,
                      y2: 1,
                      colorStops: [
                        { offset: 0, color: fade(colors[i]!, series.length > 2 ? '22' : '4d') },
                        { offset: 1, color: fade(colors[i]!, '05') },
                      ],
                    },
              },
            }),
        itemStyle: opts.bars ? { borderRadius: [4, 4, 0, 0] } : {},
        barMaxWidth: 10,
        // Buraco continua buraco (sem ligar pontos); ponto isolado aparece como marcador.
        showSymbol: hasIsolatedPoints(s.points),
        symbolSize: 4,
        connectNulls: false,
        step: false,
        data: s.points,
      })),
    ],
  };
}

/** Opção do ECharts para o mapa de calor de waits (ms de espera por segundo, por classe). */
export function waitHeatmapOption(waits: InstanceDashboard['waits'], theme: ChartTheme) {
  const { buckets } = waits;
  const at = axisTime((buckets[buckets.length - 1] ?? 0) - (buckets[0] ?? 0));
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
        `${escapeHtml(waitClassLabel(waits.classes[p.value[1]] ?? ''))} · ${formatStamp(waits.buckets[p.value[0]] ?? 0)}<br/>` +
        `${nf1.format(p.value[2])} ms de espera por segundo`,
    },
    xAxis: {
      type: 'category',
      data: waits.buckets.map((b) => at(b)),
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
export function topNRows(items: readonly { label: string; value: number }[], full?: number) {
  const max = full ?? items.reduce((m, i) => Math.max(m, i.value), 0);
  return items.map((i) => ({ ...i, share: max > 0 ? Math.min(1, i.value / max) : 0 }));
}

/** Resumo em texto de uma série (alternativa acessível ao gráfico). */
export function seriesSummary(s: DashboardSeries): string {
  const values = s.points.map(([, v]) => v).filter((v): v is number => v !== null);
  if (!values.length) return `${s.label}: ${NO_DATA} no intervalo.`;
  const max = Math.max(...values);
  const last = values[values.length - 1]!;
  // Em 7 e 30 dias cada ponto resume horas: o último ponto não é o valor de agora.
  const stepMs = s.points.length > 1 ? s.points[1]![0] - s.points[0]![0] : 0;
  if (stepMs > 3_600_000) {
    const min = Math.min(...values);
    if (min === max) return `${s.label}: estável em ${formatValue(max, s.unit)}.`;
    return `${s.label}: de ${formatValue(min, s.unit)} a ${formatValue(max, s.unit)} no gráfico.`;
  }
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

/** Uso do limite de conexões; sem limite no banco, quantas estão abertas (e não "sem dado"). */
export function connectionStat(d: InstanceDashboard) {
  const noLimit = d.stats.connectionsUsableMax.current === 0;
  return {
    title: noLimit ? 'Conexões abertas' : 'Uso de conexões',
    stat: noLimit ? d.stats.connections : d.stats.connectionUsage,
    trail: noLimit
      ? d.series.connections.find((s) => s.key === 'open')
      : statTrails(d).connectionUsage,
    detail: connectionCapacityText(d),
  };
}

/** Séries do minigráfico ao lado de cada número. */
export function statTrails(d: InstanceDashboard) {
  const of = (list: readonly DashboardSeries[], key: string) => list.find((s) => s.key === key);
  const open = of(d.series.connections, 'open');
  const max = new Map(of(d.series.connections, 'usable_max')?.points);
  const usage: DashboardSeries | undefined = open && {
    ...open,
    unit: 'ratio',
    points: open.points.map(([t, v]) => {
      const limit = max.get(t);
      return [t, v !== null && limit ? v / limit : null];
    }),
  };
  return {
    active: of(d.series.sessions, 'active'),
    blocked: of(d.series.sessions, 'blocked'),
    connectionUsage: usage,
  };
}

/**
 * Traços do minigráfico num quadro de 100 × 24. A escala parte do zero (0 a 100% para razão), para
 * uma oscilação pequena não parecer grande; buraco de coleta interrompe o traço.
 */
export function sparklinePaths(full: DashboardSeries): string[] {
  // Banco recém-conectado: o traço começa perto da primeira medida, como nos gráficos.
  const first = full.points.findIndex(([, v]) => v !== null);
  const skip = first < full.points.length / 4 ? 0 : Math.min(first, full.points.length - 10);
  const series = skip > 0 ? { ...full, points: full.points.slice(skip) } : full;
  const values = series.points.flatMap(([, v]) => (v === null ? [] : [v]));
  if (values.length < 2) return [];
  const top = series.unit === 'ratio' ? Math.max(1, ...values) : Math.max(...values);
  const last = series.points.length - 1;
  const paths: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length > 1) paths.push(`M${run.join('L')}`);
    run = [];
  };
  series.points.forEach(([, v], i) => {
    if (v === null) return flush();
    const y = top > 0 ? 22 - (v / top) * 20 : 22;
    run.push(`${((i / last) * 100).toFixed(1)} ${y.toFixed(1)}`);
  });
  flush();
  return paths;
}

/** O traço do minigráfico fechado até a base, para o preenchimento. */
export function sparklineArea(path: string): string {
  const points = path.slice(1).split('L');
  const x = (p: string) => p.split(' ')[0];
  return `${path}L${x(points[points.length - 1]!)} 24L${x(points[0]!)} 24Z`;
}

/** Por que os gráficos não cobrem o período pedido. */
export const startText = (firstMs: number) =>
  `Os gráficos começam em ${formatStamp(firstMs)}: não há medida antes disso.`;
