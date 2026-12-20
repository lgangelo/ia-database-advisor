'use client';

import type { OrganizationWithRole } from '@advisor/contracts';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';

export function AcceptInvitation() {
  const token = useSearchParams().get('token');
  const [error, setError] = useState<string | null>(token ? null : 'Link de convite incompleto.');
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<OrganizationWithRole>('/invitations/accept', { token });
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
      {token && (
        <button onClick={accept} disabled={busy}>
          {busy ? 'Aceitando…' : 'Aceitar convite'}
        </button>
      )}
    </>
  );
}
