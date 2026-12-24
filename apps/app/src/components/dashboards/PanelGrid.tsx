'use client';

import type { PanelLayout } from '@advisor/contracts';
import type { CSSProperties } from 'react';
import { readingOrder } from '@/lib/panels';
import { type PanelData, PanelWidgetView } from './PanelWidgets';

/**
 * Grade só de leitura (painéis prontos e modo de visualização dos personalizados): 12 colunas
 * pelas posições do layout; no celular, uma coluna na ordem de leitura (linha, depois coluna),
 * que também é a ordem do DOM para o leitor de tela.
 */
export function PanelGrid({ layout, data }: { layout: PanelLayout; data: PanelData }) {
  return (
    <div className="panel-grid">
      {readingOrder(layout.widgets).map((w) => (
        <div
          key={w.id}
          className="panel-cell"
          style={
            {
              '--col': `${w.x + 1} / span ${w.w}`,
              '--row': `${w.y + 1} / span ${w.h}`,
            } as CSSProperties
          }
        >
          <PanelWidgetView widget={w} data={data} />
        </div>
      ))}
    </div>
  );
}
