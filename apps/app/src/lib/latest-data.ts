import {
  type DashboardRange,
  latestDataRangeSchema,
  type LatestDataCollector,
  type LatestDataItem,
  type LatestDataReasonCode,
  type LatestDataStatus,
  latestDataStatusSchema,
  type MetricName,
} from '@advisor/contracts';
import { useCallback, useSyncExternalStore } from 'react';
import { formatValue, METRIC_LABELS, NO_DATA } from '@/lib/dashboard';

/**
 * Tela "Últimas coletas" (E10-11). Filtros espelhados na URL, como os do painel (E10-09), para o
 * link ser compartilhável: `?banco=<id>&coletor=<id>&situacao=<fresh|late|missing>&busca=<texto>
 * &pagina=<n>&serie=<chave>&intervalo=<15m|1h|6h|24h>`. Valor inválido volta ao padrão, sem erro.
 * O link só leva aos dados de quem já é membro: a API confere sessão, papel e RLS.
 */
export interface LatestDataFilters {
  instanceId: string | null;
  collector: string | null;
  status: LatestDataStatus | null;
  search: string;
  page: number;
  /** Série aberta no histórico (chave da linha). */
  series: string | null;
  range: DashboardRange;
}

export const LATEST_PARAMS = {
  instanceId: 'banco',
  collector: 'coletor',
  status: 'situacao',
  search: 'busca',
  page: 'pagina',
  series: 'serie',
  range: 'intervalo',
} as const;

export const PAGE_SIZE = 100;
export const DEFAULT_HISTORY_RANGE: DashboardRange = '1h';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLLECTOR = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$/;

export function parseLatestFilters(search: string): LatestDataFilters {
  const q = new URLSearchParams(search);
  const id = q.get(LATEST_PARAMS.instanceId);
  const collector = q.get(LATEST_PARAMS.collector);
  const status = latestDataStatusSchema.safeParse(q.get(LATEST_PARAMS.status));
  const page = Number(q.get(LATEST_PARAMS.page));
  const range = latestDataRangeSchema.safeParse(q.get(LATEST_PARAMS.range));
  const series = q.get(LATEST_PARAMS.series);
  return {
    instanceId: id && UUID.test(id) ? id.toLowerCase() : null,
    collector: collector && collector.length <= 64 && COLLECTOR.test(collector) ? collector : null,
    status: status.success ? status.data : null,
    search: (q.get(LATEST_PARAMS.search) ?? '').slice(0, 100),
    page: Number.isInteger(page) && page >= 1 && page <= 100 ? page : 1,
    series: series && series.length <= 600 ? series : null,
    range: range.success ? range.data : DEFAULT_HISTORY_RANGE,
  };
}

/** Grava os filtros na query string, preservando outros parâmetros; padrões não aparecem. */
export function latestFiltersToSearch(current: string, f: Partial<LatestDataFilters>): string {
  const q = new URLSearchParams(current);
  const set = (key: string, v: string | null | undefined) => {
    if (v === undefined) return;
    if (v === null || v === '') q.delete(key);
    else q.set(key, v);
  };
  set(LATEST_PARAMS.instanceId, f.instanceId);
  set(LATEST_PARAMS.collector, f.collector);
  set(LATEST_PARAMS.status, f.status);
  set(LATEST_PARAMS.search, f.search);
  if (f.page !== undefined) set(LATEST_PARAMS.page, f.page <= 1 ? null : String(f.page));
  set(LATEST_PARAMS.series, f.series);
  if (f.range !== undefined) {
    set(LATEST_PARAMS.range, f.range === DEFAULT_HISTORY_RANGE ? null : f.range);
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Métricas cujo nome legível contém o texto (a API casa o nome técnico e os rótulos). */
export function metricsMatchingName(search: string): MetricName[] {
  const needle = search.trim().toLocaleLowerCase('pt-BR');
  if (!needle) return [];
  return (Object.entries(METRIC_LABELS) as [MetricName, string][])
    .filter(([, label]) => label.toLocaleLowerCase('pt-BR').includes(needle))
    .map(([name]) => name);
}

/** Query da API para os filtros (o banco já resolvido: o da URL ou o primeiro da lista). */
export function latestDataQuery(f: LatestDataFilters, instanceId: string): string {
  const q = new URLSearchParams({
    targetId: instanceId,
    limit: String(PAGE_SIZE),
    offset: String((f.page - 1) * PAGE_SIZE),
  });
  if (f.collector) q.set('collector', f.collector);
  if (f.status) q.set('status', f.status);
  const search = f.search.trim();
  if (search) {
    q.set('q', search);
    const names = metricsMatchingName(search);
    if (names.length) q.set('metrics', names.join(','));
  }
  return q.toString();
}

export function historyQuery(item: LatestDataItem, instanceId: string, range: DashboardRange) {
  return new URLSearchParams({
    targetId: instanceId,
    metric: item.metric,
    labels: JSON.stringify(item.labels),
    range,
  }).toString();
}

export const STATUS_LABELS: Record<LatestDataStatus, string> = {
  fresh: 'Em dia',
  late: 'Atrasada',
  missing: 'Sem dado',
};

export const STATUS_TONE: Record<LatestDataStatus, string> = {
  fresh: 'tone-ok',
  late: 'tone-warn',
  missing: 'tone-bad',
};

/** Rótulo curto do motivo; o texto completo vem da API. */
export const REASON_LABELS: Record<LatestDataReasonCode, string> = {
  not_in_engine: 'Não existe neste tipo de banco',
  not_collected_by_agent: 'Ainda não coletada neste tipo de banco',
  database_unreachable: 'Banco inacessível',
  collector_error: 'Coletor falhou',
  collector_disabled: 'Coletor desativado',
  extension_missing: 'pg_stat_statements ausente',
  query_store_off: 'Query Store desligado',
  collector_starting: 'Coletor iniciando',
  agent_offline: 'Agente parado',
  no_series: 'Coletor não trouxe esta métrica',
  unknown: 'Motivo desconhecido',
};

export const COLLECTOR_STATE_LABELS: Record<LatestDataCollector['state'], string> = {
  ok: 'Funcionando',
  error: 'Com erro',
  disabled: 'Desativado',
  starting: 'Iniciando',
  unknown: 'Não informado pelo agente',
};

export function metricLabel(metric: MetricName): string {
  return METRIC_LABELS[metric] ?? metric;
}

/**
 * Valor principal da linha. Contador: variação por segundo (o acumulado bruto vai à parte).
 * Sem amostra: "sem dado", nunca zero.
 */
export function primaryValue(item: LatestDataItem): string {
  if (item.value === null) return NO_DATA;
  if (item.type === 'counter') {
    return item.ratePerSecond === null
      ? 'aguardando o 2º dado'
      : `${formatValue(item.ratePerSecond, item.unit)}/s`;
  }
  return formatValue(item.value, item.unit);
}

export function rawValue(item: LatestDataItem): string | null {
  if (item.type !== 'counter' || item.value === null) return null;
  return `acumulado: ${formatValue(item.value, item.unit)}`;
}

export function formatInterval(ms: number | null): string {
  if (ms === null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

const EVENT = 'advisor:latest-filters';
function subscribe(cb: () => void) {
  window.addEventListener('popstate', cb);
  window.addEventListener(EVENT, cb);
  return () => {
    window.removeEventListener('popstate', cb);
    window.removeEventListener(EVENT, cb);
  };
}

/** Filtros da URL atual, com escrita por `history.replaceState` (sem recarregar a página). */
export function useLatestDataFilters(): [
  LatestDataFilters,
  (f: Partial<LatestDataFilters>) => void,
] {
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => '',
  );
  const filters = parseLatestFilters(search);
  const update = useCallback((f: Partial<LatestDataFilters>) => {
    const next = latestFiltersToSearch(window.location.search, f);
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${next}${window.location.hash}`,
    );
    window.dispatchEvent(new Event(EVENT));
  }, []);
  return [filters, update];
}
