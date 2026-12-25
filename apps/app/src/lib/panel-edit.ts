import {
  PANEL_GRID_COLUMNS,
  PANEL_WIDGET_MAX_HEIGHT,
  type PanelLayout,
  panelLayoutSchema,
  type PanelWidget,
  WIDGET_CATALOG,
  type WidgetType,
} from '@advisor/contracts';
import { type Layout, moveElement, verticalCompactor } from 'react-grid-layout';
import { ApiError, errorMessage } from '@/lib/api';

/**
 * Edição de layout (E10-08), sem React: as mesmas regras de colisão do `react-grid-layout`
 * valem para o mouse e para o teclado. Todas as funções devolvem uma lista nova.
 */

/** Altura de uma linha e espaço entre widgets no editor, em px. */
export const EDIT_ROW_HEIGHT = 72;
export const EDIT_GAP = 12;

export function toGrid(widgets: readonly PanelWidget[]): Layout {
  return widgets.map((w) => ({
    i: w.id,
    x: w.x,
    y: w.y,
    w: w.w,
    h: w.h,
    minW: WIDGET_CATALOG[w.type].minW,
    minH: WIDGET_CATALOG[w.type].minH,
    maxW: PANEL_GRID_COLUMNS,
    maxH: PANEL_WIDGET_MAX_HEIGHT,
  }));
}

/** Aplica posições da grade; devolve a MESMA lista se nada mudou (não marca como alterado). */
export function applyGrid(widgets: readonly PanelWidget[], grid: Layout): readonly PanelWidget[] {
  const byId = new Map(grid.map((g) => [g.i, g]));
  let changed = false;
  const next = widgets.map((w) => {
    const g = byId.get(w.id);
    if (!g || (g.x === w.x && g.y === w.y && g.w === w.w && g.h === w.h)) return w;
    changed = true;
    return { ...w, x: g.x, y: g.y, w: g.w, h: g.h };
  });
  return changed ? next : widgets;
}

const compact = (grid: Layout) => verticalCompactor.compact(grid, PANEL_GRID_COLUMNS);
const clone = (widgets: readonly PanelWidget[]) => toGrid(widgets).map((g) => ({ ...g }));

/** Move uma casa na direção pedida; na vertical, avança até trocar de lugar com o vizinho. */
export function moveWidget(
  widgets: readonly PanelWidget[],
  id: string,
  dx: -1 | 0 | 1,
  dy: -1 | 0 | 1,
): readonly PanelWidget[] {
  const cur = widgets.find((w) => w.id === id);
  if (!cur) return widgets;
  const x = Math.min(Math.max(cur.x + dx, 0), PANEL_GRID_COLUMNS - cur.w);
  const bottom = Math.max(...widgets.map((w) => w.y + w.h));
  // A grade não deixa buraco: descer uma linha pode voltar ao mesmo lugar, então tenta mais longe.
  for (let step = 1; step <= (dy === 0 ? 1 : bottom); step++) {
    const y = cur.y + dy * step;
    if (y < 0) break;
    const grid = clone(widgets);
    const item = grid.find((g) => g.i === id)!;
    const moved = compact(
      moveElement(grid, item, x, y, true, false, 'vertical', PANEL_GRID_COLUMNS),
    );
    const next = applyGrid(widgets, moved);
    const now = next.find((w) => w.id === id)!;
    if (dy === 0 ? now.x !== cur.x : Math.sign(now.y - cur.y) === dy) return next;
  }
  return widgets;
}

export function resizeWidget(
  widgets: readonly PanelWidget[],
  id: string,
  dw: number,
  dh: number,
): readonly PanelWidget[] {
  const grid = clone(widgets);
  const item = grid.find((g) => g.i === id);
  if (!item) return widgets;
  item.w = Math.min(Math.max(item.w + dw, item.minW ?? 1), PANEL_GRID_COLUMNS - item.x);
  item.h = Math.min(Math.max(item.h + dh, item.minH ?? 1), PANEL_WIDGET_MAX_HEIGHT);
  // Mover para o próprio lugar empurra quem ficou por baixo do tamanho novo.
  const pushed = moveElement(
    grid,
    { ...item, y: item.y },
    item.x,
    item.y,
    true,
    false,
    'vertical',
    PANEL_GRID_COLUMNS,
  );
  return applyGrid(widgets, compact(pushed));
}

/** Acrescenta no fim do painel, no tamanho padrão do catálogo. */
export function addWidget(
  widgets: readonly PanelWidget[],
  type: WidgetType,
  instanceId: string | null,
): { widgets: readonly PanelWidget[]; added: PanelWidget } {
  const stem = type.replace(/[^a-z0-9]+/g, '-');
  let n = 1;
  while (widgets.some((w) => w.id === `${stem}-${n}`)) n++;
  const e = WIDGET_CATALOG[type];
  const added: PanelWidget = {
    id: `${stem}-${n}`,
    type,
    x: 0,
    y: widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0),
    w: e.w,
    h: e.h,
    instanceId: e.scope === 'instance' ? instanceId : null,
  };
  const next = applyGrid([...widgets, added], compact(clone([...widgets, added])));
  return { widgets: next, added: next.find((w) => w.id === added.id)! };
}

export function removeWidget(widgets: readonly PanelWidget[], id: string): readonly PanelWidget[] {
  const rest = widgets.filter((w) => w.id !== id);
  return applyGrid(rest, compact(clone(rest)));
}

/** Posição em palavras, para o leitor de tela (começa em 1, como as pessoas contam). */
export function describePosition(w: PanelWidget): string {
  return `coluna ${w.x + 1}, linha ${w.y + 1}, ${w.w} de ${PANEL_GRID_COLUMNS} colunas de largura, ${w.h} ${w.h === 1 ? 'linha' : 'linhas'} de altura`;
}

/** Confere no navegador o que o servidor vai conferir de novo; null = pode salvar. */
export function layoutProblem(layout: PanelLayout, maxWidgets: number | null): string | null {
  if (maxWidgets !== null && layout.widgets.length > maxWidgets) {
    return `Este painel tem ${layout.widgets.length} widgets; o máximo é ${maxWidgets}. Remova alguns para salvar.`;
  }
  return panelLayoutSchema.safeParse(layout).success
    ? null
    : 'O painel ficou alto demais ou com um tamanho não aceito. Remova ou reduza algum widget.';
}

/** Mensagens dos painéis: o limite é técnico (E10-10), não do plano; o resto usa o padrão. */
export function panelErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'ENTITLEMENT_LIMIT_EXCEEDED') {
      return 'O limite de painéis da organização ou de widgets por painel foi atingido.';
    }
    if (err.code === 'NOT_FOUND') return 'Painel não encontrado, ou ele não é compartilhado.';
    if (err.code === 'VALIDATION_FAILED') {
      return err.problem.errors?.[0]?.message ?? 'O painel não foi aceito.';
    }
  }
  return errorMessage(err);
}
