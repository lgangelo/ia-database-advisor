import { PANEL_LAYOUT_MAX_WIDGETS } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { parseIncomingLayout, readStoredLayout } from './panels.service';

const widget = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'org.status',
  x: 0,
  y: 0,
  w: 4,
  h: 2,
  ...extra,
});

describe('layout de painel (E10-08)', () => {
  it('aceita o formato atual; instanceId ausente vira null', () => {
    const l = parseIncomingLayout({ version: 1, widgets: [widget('a')] });
    expect(l.widgets[0]).toMatchObject({ id: 'a', instanceId: null });
  });

  it('versão antiga ou futura no envio → 422 PANEL_LAYOUT_VERSION', () => {
    for (const version of [0, 2]) {
      expect(() => parseIncomingLayout({ version, widgets: [] })).toThrow(
        expect.objectContaining({ code: 'PANEL_LAYOUT_VERSION', kind: 'unprocessable' }),
      );
    }
  });

  it('inválido → 400 com o caminho do campo', () => {
    const cases: unknown[][] = [
      [widget('a', { type: 'sql.custom' })], // tipo fora do catálogo
      [widget('a', { x: 10, w: 4 })], // passa da largura
      [widget('a'), widget('a')], // id repetido
      [widget('A b')], // id inválido
      [widget('a', { instanceId: '0193f6a0-1111-7222-8333-000000000001' })], // org preso a banco
      [widget('a', { query: 'up' })], // campo desconhecido (nada de consulta livre)
      [widget('a', { h: 99 })], // alto demais
    ];
    for (const widgets of cases) {
      let err: { code?: string; kind?: string; details?: { errors?: { path: string }[] } } = {};
      try {
        parseIncomingLayout({ version: 1, widgets } as never);
      } catch (e) {
        err = e as typeof err;
      }
      expect(err, JSON.stringify(widgets)).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(err.details?.errors?.[0]?.path).toMatch(/^layout/);
    }
  });

  it('layout enorme: mais widgets que o teto técnico → 400', () => {
    const widgets = Array.from({ length: PANEL_LAYOUT_MAX_WIDGETS + 1 }, (_, i) =>
      widget(`w${i}`, { y: i }),
    );
    expect(() => parseIncomingLayout({ version: 1, widgets })).toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    );
  });

  it('layout gravado em versão antiga abre com aviso, sem derrubar a tela', () => {
    expect(readStoredLayout(0, { widgets: [] })).toEqual({
      layout: null,
      error: expect.stringContaining('formato antigo (versão 0)'),
    });
    expect(readStoredLayout(1, { version: 1, widgets: 'x' })).toMatchObject({ layout: null });
    expect(
      readStoredLayout(1, { version: 1, widgets: [widget('a')] }).layout?.widgets,
    ).toHaveLength(1);
  });
});
