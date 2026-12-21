'use client';

import type { OrganizationWithRole } from '@advisor/contracts';
import { useState } from 'react';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { INVITATION_TOKEN_KEY, useLinkToken } from '@/lib/link-token';

export function AcceptInvitation() {
  // Guardado na aba: sem sessão, o aceite passa pelo login e volta para cá sem o token na URL.
  const token = useLinkToken(INVITATION_TOKEN_KEY);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (token === undefined) return <p className="loading">Carregando…</p>;
  if (!token) return <Notice kind="error">Link de convite incompleto.</Notice>;

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<OrganizationWithRole>('/invitations/accept', { token });
      window.sessionStorage.removeItem(INVITATION_TOKEN_KEY);
      window.location.assign(`/orgs/${res.organization.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  // Aceitar exige um clique (e sessão): abrir o link não basta para entrar na organização.
  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      <button onClick={accept} disabled={busy}>
        {busy ? 'Aceitando…' : 'Aceitar convite'}
      </button>
    </>
  );
}
