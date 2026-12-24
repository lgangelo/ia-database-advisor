'use client';

import { useParams } from 'next/navigation';
import { useWorkspace } from '@/components/AppShell';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { PanelGrid } from '@/components/dashboards/PanelGrid';
import { usePanelData } from '@/components/dashboards/PanelWidgets';
import { Notice } from '@/components/ui';
import { useDashboardFilters } from '@/lib/filters';
import { needsFilterInstance, rolePanel } from '@/lib/panels';

const EMPTY = { version: 1 as const, widgets: [] };

/** Um painel pronto (E10-07), com os filtros globais na URL (E10-09). */
export function PanelView() {
  const { org } = useWorkspace();
  const params = useParams<{ painelId: string }>();
  const panel = rolePanel(params.painelId);
  const [filters, setFilters] = useDashboardFilters('15m');
  const data = usePanelData(org?.id ?? '', panel?.layout ?? EMPTY, filters);
  if (!org) return null;
  const base = `/orgs/${encodeURIComponent(org.id)}`;
  if (!panel) return <Notice kind="error">Painel não encontrado.</Notice>;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/paineis`}>Painéis</a> · pronto
          </p>
          <h1>{panel.title}</h1>
          <p className="muted">{panel.description}</p>
        </div>
      </div>
      <FilterBar filters={filters} onChange={setFilters} instances={data.global?.options} />
      {needsFilterInstance(panel.layout) && !filters.instanceId && (
        <Notice kind="info">
          Alguns widgets mostram um banco só: escolha o banco no filtro acima.
        </Notice>
      )}
      <PanelGrid layout={panel.layout} data={data} />
      <p className="muted">Atualiza sozinho a cada 30 segundos.</p>
    </>
  );
}
