'use client';

import type { ClosedOrganization } from '@advisor/contracts';
import { useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime } from '@/lib/device';

/** Zona de perigo (só owner): o diálogo pede o nome da organização para confirmar. */
export function CloseOrganization({ orgId, orgName }: { orgId: string; orgName: string }) {
  const confirm = useConfirm();
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState<ClosedOrganization | null>(null);

  async function close() {
    const ok = await confirm({
      title: `Encerrar a organização "${orgName}"?`,
      effect:
        'O acesso é bloqueado na hora e os convites pendentes são cancelados. Depois de 30 dias, os dados são apagados de vez, inclusive o histórico de auditoria.',
      undo: 'Sim, por 30 dias: um proprietário pode reabrir em Organizações. Depois disso, não.',
      affected: 'Todos os membros da organização.',
      action: 'Encerrar organização',
      typeToConfirm: orgName,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      setClosed(
        await api.post<ClosedOrganization>(`/orgs/${encodeURIComponent(orgId)}/close`, {
          confirmName: orgName,
        }),
      );
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  if (closed) {
    return (
      <Notice>
        Organização encerrada. Os dados serão apagados em {formatDateTime(closed.purgeAfter)}. Até
        lá, você pode reabri-la em Organizações. <a href="/organizacoes">Ir para Organizações</a>
      </Notice>
    );
  }

  return (
    <section className="panel danger-zone" aria-labelledby="encerrar">
      <h2 id="encerrar">Encerrar organização</h2>
      <p className="muted">
        A organização fica bloqueada na hora para todos os membros e os convites pendentes são
        cancelados. Depois de <strong>30 dias</strong>, os dados são apagados de vez, inclusive o
        histórico de auditoria dela. Até lá, só um proprietário pode reabrir.
      </p>
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <button type="button" className="danger" disabled={busy} onClick={() => void close()}>
        {busy ? 'Encerrando…' : 'Encerrar organização'}
      </button>
    </section>
  );
}
