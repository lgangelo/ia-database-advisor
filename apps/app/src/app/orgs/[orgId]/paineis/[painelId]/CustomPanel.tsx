'use client';

import {
  type ListPanelsResponse,
  type Panel,
  PANEL_LAYOUT_VERSION,
  type PanelLayout,
  type PanelVisibility,
  type PanelWidget,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { useWorkspace } from '@/components/AppShell';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { PanelBankNotice, usePanelBanks } from '@/components/dashboards/PanelBank';
import { PanelEditor } from '@/components/dashboards/PanelEditor';
import { PanelGrid } from '@/components/dashboards/PanelGrid';
import { usePanelData } from '@/components/dashboards/PanelWidgets';
import { Field, Notice } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useDashboardFilters } from '@/lib/filters';
import { layoutProblem, panelErrorMessage } from '@/lib/panel-edit';
import { needsFilterInstance, panelBank } from '@/lib/panels';
import { canSharePanels } from '@/lib/roles';
import { CopyPanelButton } from '../CopyPanelButton';

interface Draft {
  name: string;
  visibility: PanelVisibility;
  widgets: readonly PanelWidget[];
}
const draftOf = (p: Panel): Draft => ({
  name: p.name,
  visibility: p.visibility,
  widgets: p.layout?.widgets ?? [],
});

/** Um painel personalizado (E10-08): leitura para quem pode ver; edição só do dono. */
export function CustomPanel({ id }: { id: string }) {
  const confirm = useConfirm();
  const { org } = useWorkspace();
  const orgId = org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const url = `${base}/panels/${encodeURIComponent(id)}`;
  const [panel, setPanel] = useState<Panel | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const { banks, error: banksError } = usePanelBanks(orgId);
  const instances = banks ?? [];
  const [maxWidgets, setMaxWidgets] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [filters, setFilters] = useDashboardFilters('15m');

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const p = await api.get<Panel>(url);
      setPanel(p);
      setError(null);
      setConflict(false);
      // Painel recém-criado (ou cópia) abre direto na edição.
      const q = new URLSearchParams(window.location.search);
      if (p.mine && q.has('editar')) {
        setDraft(draftOf(p));
        q.delete('editar');
        const s = q.toString();
        window.history.replaceState(null, '', `${window.location.pathname}${s ? `?${s}` : ''}`);
      }
    } catch (err) {
      setError(panelErrorMessage(err));
    }
  }, [orgId, url]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!orgId) return;
    // Só avisa o limite na edição: sem ele o painel continua legível.
    api.get<ListPanelsResponse>(`${base}/panels`).then(
      (r) => setMaxWidgets(r.limits.widgets),
      () => undefined,
    );
  }, [base, orgId]);

  const widgets = draft?.widgets ?? panel?.layout?.widgets;
  const layout = useMemo<PanelLayout>(
    () => ({ version: PANEL_LAYOUT_VERSION, widgets: [...(widgets ?? [])] }),
    [widgets],
  );
  const bank = panelBank(layout, filters, instances);
  const data = usePanelData(orgId, layout, filters, bank.id);
  const saved = panel ? draftOf(panel) : null;
  const dirty =
    !!draft &&
    !!saved &&
    (draft.name.trim() !== saved.name ||
      draft.visibility !== saved.visibility ||
      JSON.stringify(draft.widgets) !== JSON.stringify(saved.widgets) ||
      panel?.layout === null);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (!org) return null;
  if (!panel) {
    return error ? (
      <>
        <Notice kind="error">{error}</Notice>
        <p>
          <a href={`${base}/paineis`}>Ver painéis →</a>
        </p>
      </>
    ) : (
      <p className="loading">Carregando…</p>
    );
  }
  const current = panel;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft || saving) return;
    const problem = layoutProblem(layout, maxWidgets);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const p = await api.patch<Panel>(url, {
        revision: current.revision,
        name: draft.name.trim(),
        visibility: draft.visibility,
        layout,
      });
      setPanel(p);
      setDraft(null);
      setNotice('Painel salvo.');
    } catch (err) {
      setConflict(err instanceof ApiError && err.code === 'PANEL_REVISION_CONFLICT');
      setError(panelErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const discard = (title: string, effect: string, action: string) =>
    confirm({
      title,
      effect,
      undo: 'Não. O que não foi salvo se perde.',
      affected: 'Só você. O painel salvo não muda.',
      action,
    });

  async function cancel() {
    if (
      dirty &&
      !(await discard(
        'Descartar as mudanças?',
        'O painel volta ao que estava salvo.',
        'Descartar mudanças',
      ))
    ) {
      return;
    }
    setDraft(null);
    setError(null);
    setConflict(false);
  }

  async function remove() {
    if (
      !(await confirm({
        title: `Remover o painel "${current.name}"?`,
        effect: 'O painel some da lista. Os bancos e os dados coletados não mudam.',
        undo: 'Não. Para ter o painel de volta, é preciso montar outro.',
        affected:
          current.visibility === 'organization'
            ? 'Toda a organização: o painel é compartilhado.'
            : 'Só você: o painel não é compartilhado.',
        action: 'Remover painel',
      }))
    ) {
      return;
    }
    try {
      await api.delete(url);
      window.location.assign(`${base}/paineis`);
    } catch (err) {
      setError(panelErrorMessage(err));
    }
  }

  const shareAllowed = canSharePanels(org.role) || current.visibility === 'organization';
  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <p className="eyebrow">
            <a href={`${base}/paineis`}>Meus painéis</a> ·{' '}
            {current.visibility === 'organization' ? 'compartilhado na organização' : 'só seu'}
          </p>
          <h1>{current.name}</h1>
          {!current.mine && <p className="muted">De {current.owner.name}. Só o dono altera.</p>}
        </div>
        {!draft && (
          <div className="actions-row">
            {current.mine && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setNotice(null);
                    setDraft(draftOf(current));
                  }}
                >
                  Editar
                </button>
                <button type="button" className="danger" onClick={() => void remove()}>
                  Remover
                </button>
              </>
            )}
            {!current.mine && current.layout && (
              <CopyPanelButton
                base={base}
                name={current.name}
                layout={current.layout}
                onError={setError}
              />
            )}
          </div>
        )}
      </div>
      {error && (
        <Notice kind="error">
          {error}{' '}
          {conflict && (
            <button
              type="button"
              className="text-link"
              onClick={async () => {
                const ok = await discard(
                  'Recarregar o painel?',
                  'A versão mais nova é carregada e as mudanças desta aba somem.',
                  'Recarregar',
                );
                if (!ok) return;
                setDraft(null);
                void load();
              }}
            >
              Recarregar
            </button>
          )}
        </Notice>
      )}
      {notice && !draft && <Notice>{notice}</Notice>}
      {current.layoutError && <Notice kind="warning">{current.layoutError}</Notice>}
      {draft && (
        <form className="filter-bar" aria-label="Dados do painel" onSubmit={(e) => void save(e)}>
          <Field
            label="Nome"
            name="nome-painel"
            value={draft.name}
            maxLength={80}
            required
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <div className="field">
            <label htmlFor="visibilidade">Quem vê</label>
            <select
              id="visibilidade"
              value={draft.visibility}
              onChange={(e) =>
                setDraft({ ...draft, visibility: e.target.value as PanelVisibility })
              }
            >
              <option value="private">Só eu</option>
              <option value="organization" disabled={!shareAllowed}>
                Toda a organização{shareAllowed ? '' : ' (seu papel não compartilha)'}
              </option>
            </select>
          </div>
          <div className="field">
            <div className="actions-row">
              <button type="submit" disabled={saving || !dirty}>
                {saving ? 'Salvando…' : 'Salvar'}
              </button>
              <button type="button" className="secondary" onClick={() => void cancel()}>
                Cancelar
              </button>
            </div>
          </div>
        </form>
      )}
      <FilterBar
        filters={filters}
        onChange={setFilters}
        instances={instances}
        singleBank={bank.single}
        bankId={bank.id}
      />
      {needsFilterInstance(layout) && (
        <PanelBankNotice base={base} bank={bank} banks={banks} error={banksError} />
      )}
      {draft ? (
        <PanelEditor
          widgets={draft.widgets}
          onChange={(w) => setDraft((d) => (d ? { ...d, widgets: w } : d))}
          data={data}
          instances={instances}
          maxWidgets={maxWidgets}
        />
      ) : layout.widgets.length === 0 ? (
        <p className="muted empty">
          {current.mine ? 'Painel vazio. Use “Editar” para adicionar blocos.' : 'Painel vazio.'}
        </p>
      ) : (
        <>
          <PanelGrid layout={layout} data={data} />
          <p className="muted">Atualiza sozinho.</p>
        </>
      )}
    </>
  );
}
