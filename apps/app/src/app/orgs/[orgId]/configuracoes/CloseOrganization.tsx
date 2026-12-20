'use client';

import type { ClosedOrganization } from '@advisor/contracts';
import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { formatDateTime } from '@/lib/device';

/** Zona de perigo (só owner): encerra a organização digitando o nome para confirmar. */
export function CloseOrganization({ orgId, orgName }: { orgId: string; orgName: string }) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState<ClosedOrganization | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setClosed(
        await api.post<ClosedOrganization>(`/orgs/${encodeURIComponent(orgId)}/close`, {
          confirmName: typed,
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

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <section className="panel danger-zone" aria-labelledby="encerrar">
      <h2 id="encerrar">Encerrar organização</h2>
      <p className="muted">
        A organização fica bloqueada na hora para todos os membros e os convites pendentes são
        cancelados. Depois de <strong>30 dias</strong>, os dados são apagados de vez, inclusive o
        histórico de auditoria dela. Até lá, só um proprietário pode reabrir.
      </p>
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <form onSubmit={submit} noValidate>
        <Field
          label={`Digite "${orgName}" para confirmar`}
          name="confirmName"
          autoComplete="off"
          value={typed}
          onChange={(e) => setTyped(e.currentTarget.value)}
          error={apiErr?.fieldError('confirmName')}
        />
        <button type="submit" className="danger" disabled={busy || typed.trim() !== orgName}>
          {busy ? 'Encerrando…' : 'Encerrar organização'}
        </button>
      </form>
    </section>
  );
}
