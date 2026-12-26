'use client';

import { useParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { PanelBankNotice, usePanelBanks } from '@/components/dashboards/PanelBank';
import { PanelGrid } from '@/components/dashboards/PanelGrid';
import { usePanelData } from '@/components/dashboards/PanelWidgets';
import { Notice } from '@/components/ui';
import { useDashboardFilters } from '@/lib/filters';
import { managementPeriod, usesManagement } from '@/lib/management';
import { needsFilterInstance, panelBank, rolePanel } from '@/lib/panels';
import { CopyPanelButton } from '../CopyPanelButton';
import { CustomPanel } from './CustomPanel';

/** Risco e tendência não se leem em 15 minutos. */
const MANAGEMENT_RANGES = ['7d', '30d'] as const;
const EMPTY = { version: 1 as const, widgets: [] };

/** Painel pronto (a chave do papel) ou personalizado (o id). */
export function PanelView() {
  const { painelId } = useParams<{ painelId: string }>();
  return rolePanel(painelId) ? <ReadyPanel id={painelId} /> : <CustomPanel id={painelId} />;
}

/** Um painel pronto (E10-07), com os filtros globais na URL (E10-09). */
function ReadyPanel({ id }: { id: string }) {
  const { org } = useWorkspace();
  const panel = rolePanel(id);
  const [copyError, setCopyError] = useState<string | null>(null);
  const layout = panel?.layout ?? EMPTY;
  const management = usesManagement(layout);
  const [chosen, setFilters] = useDashboardFilters(management ? '30d' : '15m');
  // Link antigo com 15 min ou 24 h: mostra 7 dias, e o botão marcado é o do que está na tela.
  const range = management ? managementPeriod(chosen.range) : chosen.range;
  const filters = useMemo(() => ({ ...chosen, range }), [chosen, range]);
  const { banks, error: banksError } = usePanelBanks(org?.id ?? '');
  const bank = panelBank(layout, filters, banks ?? []);
  const data = usePanelData(org?.id ?? '', layout, filters, bank.id);
  if (!org) return null;
  const base = `/orgs/${encodeURIComponent(org.id)}`;
  if (!panel) return <Notice kind="error">Painel não encontrado.</Notice>;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/paineis`}>Meus painéis</a> · pronto
          </p>
          <h1>{panel.title}</h1>
          <p className="muted">{panel.description}</p>
        </div>
        <div className="actions-row">
          <CopyPanelButton
            base={base}
            name={panel.title}
            layout={panel.layout}
            onError={setCopyError}
          />
        </div>
      </div>
      {copyError && <Notice kind="error">{copyError}</Notice>}
      <FilterBar
        filters={filters}
        onChange={setFilters}
        instances={banks ?? undefined}
        singleBank={bank.single}
        bankId={bank.id}
        ranges={management ? MANAGEMENT_RANGES : undefined}
      />
      {needsFilterInstance(panel.layout) && (
        <PanelBankNotice base={base} bank={bank} banks={banks} error={banksError} />
      )}
      {banks === null && !banksError && bank.single && !bank.id ? (
        <p className="loading">Carregando…</p>
      ) : (
        <PanelGrid layout={panel.layout} data={data} />
      )}
      <p className="muted">Atualiza sozinho.</p>
    </>
  );
}
