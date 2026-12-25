import { panelLayoutSchema, type PanelWidget } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  addWidget,
  applyGrid,
  describePosition,
  layoutProblem,
  moveWidget,
  removeWidget,
  resizeWidget,
  toGrid,
} from '@/lib/panel-edit';
import { ROLE_PANELS } from '@/lib/panels';

const w = (id: string, x: number, y: number, ww = 4, h = 2): PanelWidget => ({
  id,
  type: 'org.status',
  x,
  y,
  w: ww,
  h,
  instanceId: null,
});
const pos = (l: readonly PanelWidget[], id: string) => {
  const p = l.find((x) => x.id === id)!;
  return [p.x, p.y, p.w, p.h];
};
const overlaps = (l: readonly PanelWidget[]) =>
  l.some((a, i) =>
    l
      .slice(i + 1)
      .some((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h),
  );

describe('edição de layout (E10-08)', () => {
  it('move pelo teclado: lado, limite da grade e troca com o vizinho de baixo', () => {
    const l = [w('a', 0, 0), w('b', 0, 2)];
    expect(pos(moveWidget(l, 'a', 1, 0), 'a')).toEqual([1, 0, 4, 2]);
    expect(moveWidget(l, 'a', -1, 0)).toBe(l); // já na borda: nada muda
    expect(moveWidget(l, 'a', 0, -1)).toBe(l);
    const down = moveWidget(l, 'a', 0, 1);
    expect(pos(down, 'a')[1]).toBeGreaterThan(pos(down, 'b')[1]!);
    const up = moveWidget(down, 'a', 0, -1);
    expect(pos(up, 'a')).toEqual([0, 0, 4, 2]);
    expect(pos(up, 'b')).toEqual([0, 2, 4, 2]);
    expect(l[0]).toMatchObject({ x: 0, y: 0 }); // a entrada não é alterada
  });

  it('redimensiona dentro do mínimo e da grade, sem sobrepor', () => {
    const l = [w('a', 0, 0), w('b', 4, 0), w('c', 0, 2)];
    const wide = resizeWidget(l, 'a', 1, 0);
    expect(pos(wide, 'a')).toEqual([0, 0, 5, 2]);
    expect(overlaps(wide)).toBe(false);
    const tall = resizeWidget(l, 'a', 0, 1);
    expect(pos(tall, 'a')).toEqual([0, 0, 4, 3]);
    expect(overlaps(tall)).toBe(false);
    expect(pos(resizeWidget([w('a', 0, 0, 3)], 'a', -1, 0), 'a')).toEqual([0, 0, 3, 2]);
    const edge = [w('a', 8, 0)];
    expect(resizeWidget(edge, 'a', 1, 0)).toBe(edge);
  });

  it('adiciona com id livre no fim e remove sem deixar buraco', () => {
    const one = addWidget([], 'db.active_sessions', '0193f6c2-0000-7000-8000-000000000001');
    expect(one.added).toMatchObject({ id: 'db-active-sessions-1', x: 0, y: 0 });
    const two = addWidget(one.widgets, 'db.active_sessions', null);
    expect(two.added).toMatchObject({ id: 'db-active-sessions-2', y: 2, instanceId: null });
    // Widget da organização nunca fica preso a um banco.
    expect(addWidget([], 'org.status', 'x').added.instanceId).toBeNull();
    expect(removeWidget(two.widgets, 'db-active-sessions-1')).toEqual([{ ...two.added, y: 0 }]);
  });

  it('qualquer sequência sobre os painéis prontos continua válida para o servidor', () => {
    for (const p of ROLE_PANELS) {
      let l: readonly PanelWidget[] = p.layout.widgets;
      for (const id of p.layout.widgets.map((x) => x.id)) {
        l = moveWidget(l, id, 1, 0);
        l = moveWidget(l, id, 0, 1);
        l = resizeWidget(l, id, 1, 1);
        l = moveWidget(l, id, 0, -1);
        l = resizeWidget(l, id, -2, -1);
        expect(overlaps(l), `${p.key}/${id}`).toBe(false);
      }
      expect(panelLayoutSchema.safeParse({ version: 1, widgets: l }).success).toBe(true);
    }
  });

  it('sem mudança devolve a mesma lista (não marca o painel como alterado)', () => {
    const l = [w('a', 0, 0)];
    expect(applyGrid(l, toGrid(l))).toBe(l);
  });

  it('descreve a posição e recusa layout acima do limite ou alto demais', () => {
    expect(describePosition(w('a', 2, 1))).toBe(
      'coluna 3, linha 2, 4 de 12 colunas de largura, 2 linhas de altura',
    );
    const l = { version: 1 as const, widgets: [w('a', 0, 0), w('b', 4, 0)] };
    expect(layoutProblem(l, 2)).toBeNull();
    expect(layoutProblem(l, 1)).toContain('o máximo é 1');
    expect(layoutProblem({ version: 1, widgets: [w('a', 0, 199)] }, null)).toContain('alto demais');
  });
});
