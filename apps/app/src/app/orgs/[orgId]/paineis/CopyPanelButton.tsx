'use client';

import type { Panel, PanelLayout } from '@advisor/contracts';
import { useState } from 'react';
import { api } from '@/lib/api';
import { panelErrorMessage } from '@/lib/panel-edit';

/** Cria um painel privado com o layout dado e abre na edição ("Personalizar uma cópia"). */
export function CopyPanelButton(props: {
  base: string;
  name: string;
  layout: PanelLayout;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        api
          .post<Panel>(`${props.base}/panels`, {
            name: `Cópia de ${props.name}`.slice(0, 80),
            layout: props.layout,
          })
          .then(
            (p) => window.location.assign(`${props.base}/paineis/${p.id}?editar=1`),
            (err: unknown) => {
              setBusy(false);
              props.onError(panelErrorMessage(err));
            },
          );
      }}
    >
      {busy ? 'Copiando…' : 'Personalizar uma cópia'}
    </button>
  );
}
