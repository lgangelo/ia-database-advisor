import {
  type DashboardRange,
  dashboardRangeSchema,
  type InstanceEnvironment,
  instanceEnvironmentSchema,
} from '@advisor/contracts';
import { useCallback, useSyncExternalStore } from 'react';

/**
 * Filtros globais dos painéis (E10-09), espelhados na URL para o link ser compartilhável:
 * `?banco=<id>&ambiente=<production|staging|development|other>&intervalo=<15m|1h|6h|24h>`.
 * O link só leva aos dados de quem já é membro da organização: a API confere a sessão e o RLS.
 * Valor inválido na URL é ignorado (volta ao padrão), nunca vira erro na tela.
 */
export interface DashboardFilters {
  instanceId: string | null;
  environment: InstanceEnvironment | null;
  range: DashboardRange;
}

export const FILTER_PARAMS = { instanceId: 'banco', environment: 'ambiente', range: 'intervalo' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseFilters(search: string, defaultRange: DashboardRange): DashboardFilters {
  const q = new URLSearchParams(search);
  const id = q.get(FILTER_PARAMS.instanceId);
  const env = instanceEnvironmentSchema.safeParse(q.get(FILTER_PARAMS.environment));
  const range = dashboardRangeSchema.safeParse(q.get(FILTER_PARAMS.range));
  return {
    instanceId: id && UUID.test(id) ? id.toLowerCase() : null,
    environment: env.success ? env.data : null,
    range: range.success ? range.data : defaultRange,
  };
}

/** Grava os filtros na query string, preservando outros parâmetros; padrões não aparecem. */
export function filtersToSearch(
  current: string,
  f: Partial<DashboardFilters>,
  defaultRange: DashboardRange,
): string {
  const q = new URLSearchParams(current);
  const set = (key: string, v: string | null | undefined) => {
    if (v === undefined) return;
    if (v === null || v === '') q.delete(key);
    else q.set(key, v);
  };
  set(FILTER_PARAMS.instanceId, f.instanceId);
  set(FILTER_PARAMS.environment, f.environment);
  if (f.range !== undefined) set(FILTER_PARAMS.range, f.range === defaultRange ? null : f.range);
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Query da API do painel global para os filtros. */
export function globalDashboardQuery(f: DashboardFilters): string {
  const q = new URLSearchParams({ range: f.range });
  if (f.instanceId) q.set('instanceId', f.instanceId);
  if (f.environment) q.set('environment', f.environment);
  return q.toString();
}

const EVENT = 'advisor:filters';
function subscribe(cb: () => void) {
  window.addEventListener('popstate', cb);
  window.addEventListener(EVENT, cb);
  return () => {
    window.removeEventListener('popstate', cb);
    window.removeEventListener(EVENT, cb);
  };
}

/** Filtros da URL atual, com escrita por `history.replaceState` (sem recarregar a página). */
export function useDashboardFilters(
  defaultRange: DashboardRange,
): [DashboardFilters, (f: Partial<DashboardFilters>) => void] {
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => '',
  );
  const filters = parseFilters(search, defaultRange);
  const update = useCallback(
    (f: Partial<DashboardFilters>) => {
      const next = filtersToSearch(window.location.search, f, defaultRange);
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${next}${window.location.hash}`,
      );
      window.dispatchEvent(new Event(EVENT));
    },
    [defaultRange],
  );
  return [filters, update];
}
