'use client';

import {
  type DashboardFilterOption,
  PANEL_GRID_COLUMNS,
  type PanelWidget,
  WIDGET_CATALOG,
  WIDGET_TYPES,
  type WidgetType,
} from '@advisor/contracts';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { GridLayout, useContainerWidth } from 'react-grid-layout';
import {
  addWidget,
  applyGrid,
  describePosition,
  EDIT_GAP,
  EDIT_ROW_HEIGHT,
  moveWidget,
  removeWidget,
  resizeWidget,
  toGrid,
} from '@/lib/panel-edit';
import { readingOrder } from '@/lib/panels';
import { type PanelData, PanelWidgetView } from './PanelWidgets';

/** Abaixo disso (o mesmo corte da grade de leitura) o painel é uma coluna só. */
const NARROW_PX = 640;

const ARROWS: Record<string, [-1 | 0 | 1, -1 | 0 | 1]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * Editor de painel (E10-08): arrastar pelo cabeçalho e redimensionar pelo canto com o
 * `react-grid-layout` (D-19); pelo teclado, setas no botão de mover e Shift+setas para o
 * tamanho, com a nova posição anunciada. O conteúdo fica inerte para um arraste não abrir link.
 */
export function PanelEditor(props: {
  widgets: readonly PanelWidget[];
  onChange: (w: readonly PanelWidget[]) => void;
  data: PanelData;
  instances: readonly DashboardFilterOption[];
  maxWidgets: number | null;
}) {
  const { widgets, onChange, data, instances, maxWidgets } = props;
  const { width, containerRef, mounted } = useContainerWidth();
  const [announce, setAnnounce] = useState('');
  const [type, setType] = useState<WidgetType>('org.status');
  const [bank, setBank] = useState('');
  const focusId = useRef<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const narrow = mounted && width < NARROW_PX;
  const full = maxWidgets !== null && widgets.length >= maxWidgets;
  const grid = useMemo(() => toGrid(widgets), [widgets]);
  const ordered = useMemo(() => readingOrder(widgets), [widgets]);

  const nameOf = (w: PanelWidget) => {
    const title = WIDGET_CATALOG[w.type].title;
    if (!w.instanceId) return title;
    return `${title} · ${instances.find((i) => i.id === w.instanceId)?.name ?? 'banco não encontrado'}`;
  };

  // A ordem no DOM segue a leitura: ao mover, o elemento pode trocar de lugar e perder o foco.
  useEffect(() => {
    if (!focusId.current) return;
    document.getElementById(`mover-${focusId.current}`)?.focus();
    focusId.current = null;
  }, [widgets]);

  function onKey(e: KeyboardEvent, w: PanelWidget) {
    const dir = ARROWS[e.key];
    if (!dir || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    const next = e.shiftKey
      ? resizeWidget(widgets, w.id, dir[0], dir[1])
      : moveWidget(widgets, w.id, dir[0], dir[1]);
    if (next === widgets) {
      setAnnounce(`${nameOf(w)}: já está no limite. ${describePosition(w)}.`);
      return;
    }
    focusId.current = w.id;
    onChange(next);
    setAnnounce(`${nameOf(w)}: ${describePosition(next.find((x) => x.id === w.id)!)}.`);
  }

  function add() {
    const r = addWidget(widgets, type, bank || null);
    onChange(r.widgets);
    setAnnounce(`${nameOf(r.added)} adicionado: ${describePosition(r.added)}.`);
  }

  function remove(w: PanelWidget) {
    onChange(removeWidget(widgets, w.id));
    setAnnounce(`${nameOf(w)} removido.`);
    addButton.current?.focus();
  }

  const frame = (w: PanelWidget) => (
    <>
      <div className="panel-edit-head">
        {narrow ? (
          <span className="panel-edit-title">{nameOf(w)}</span>
        ) : (
          <button
            type="button"
            id={`mover-${w.id}`}
            className="panel-move"
            aria-label={`Mover ${nameOf(w)}`}
            aria-describedby="editor-ajuda"
            title={nameOf(w)}
            onKeyDown={(e) => onKey(e, w)}
          >
            <span aria-hidden="true">⠿</span>
            <span className="panel-edit-title">{nameOf(w)}</span>
          </button>
        )}
        <button
          type="button"
          className="panel-remove"
          aria-label={`Remover ${nameOf(w)}`}
          onClick={() => remove(w)}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <div className="panel-edit-body" inert>
        <PanelWidgetView widget={w} data={data} />
      </div>
    </>
  );

  return (
    <section aria-label="Editor do painel">
      <form
        className="filter-bar"
        aria-label="Adicionar widget"
        onSubmit={(e) => {
          e.preventDefault();
          if (!full) add();
        }}
      >
        <div className="field">
          <label htmlFor="novo-widget">Widget</label>
          <select
            id="novo-widget"
            value={type}
            aria-describedby="novo-widget-dica"
            onChange={(e) => setType(e.target.value as WidgetType)}
          >
            {(['org', 'instance'] as const).map((scope) => (
              <optgroup key={scope} label={scope === 'org' ? 'Todos os bancos' : 'Um banco'}>
                {WIDGET_TYPES.filter((t) => WIDGET_CATALOG[t].scope === scope).map((t) => (
                  <option key={t} value={t}>
                    {WIDGET_CATALOG[t].title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        {WIDGET_CATALOG[type].scope === 'instance' && (
          <div className="field">
            <label htmlFor="novo-widget-banco">Banco do widget</label>
            <select id="novo-widget-banco" value={bank} onChange={(e) => setBank(e.target.value)}>
              <option value="">O escolhido no filtro</option>
              {instances.map((i) => (
                <option key={i.id} value={i.id}>
                  Sempre {i.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <button ref={addButton} type="submit" aria-disabled={full || undefined}>
            Adicionar
          </button>
        </div>
        <p id="novo-widget-dica" className="muted panel-edit-hint">
          {WIDGET_CATALOG[type].description}{' '}
          {maxWidgets !== null && `${widgets.length} de ${maxWidgets} widgets.`}
          {full && ' Remova um para adicionar outro.'}
        </p>
      </form>
      <p id="editor-ajuda" className="muted">
        {narrow
          ? 'Nesta largura o painel é uma coluna só. Dá para adicionar e remover; para arrastar e redimensionar, use uma tela maior.'
          : 'Arraste pelo título e redimensione pelo canto. No teclado: setas movem, Shift + setas mudam o tamanho.'}
      </p>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announce}
      </p>
      <div ref={containerRef} className="panel-editor">
        {widgets.length === 0 && (
          <p className="muted empty">Painel vazio. Escolha um widget acima e use “Adicionar”.</p>
        )}
        {mounted && narrow && (
          <div className="panel-grid">
            {ordered.map((w) => (
              <div key={w.id} className="panel-edit-item">
                {frame(w)}
              </div>
            ))}
          </div>
        )}
        {mounted && !narrow && widgets.length > 0 && (
          <GridLayout
            width={width}
            layout={grid}
            gridConfig={{
              cols: PANEL_GRID_COLUMNS,
              rowHeight: EDIT_ROW_HEIGHT,
              margin: [EDIT_GAP, EDIT_GAP],
              containerPadding: [0, 0],
            }}
            dragConfig={{ enabled: true, handle: '.panel-edit-head', cancel: '.panel-remove' }}
            resizeConfig={{ enabled: true, handles: ['se'] }}
            onLayoutChange={(l) => {
              const next = applyGrid(widgets, l);
              if (next !== widgets) onChange(next);
            }}
          >
            {ordered.map((w) => (
              <div key={w.id} className="panel-edit-item">
                {frame(w)}
              </div>
            ))}
          </GridLayout>
        )}
      </div>
    </section>
  );
}
