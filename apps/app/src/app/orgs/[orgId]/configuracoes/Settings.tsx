'use client';

import type { Organization, OrganizationWithRole } from '@advisor/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { billingPath } from '@/lib/billing';
import { formatDateTime } from '@/lib/device';
import { CloseOrganization } from './CloseOrganization';

/** Dados da organização; nome editável por proprietário e administrador; encerrar só proprietário. */
export function Settings() {
  const { org, reload } = useWorkspace();
  const [detail, setDetail] = useState<OrganizationWithRole | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  useEffect(() => {
    if (!base) return;
    api
      .get<OrganizationWithRole>(base)
      .then(setDetail)
      .catch((err: unknown) => setError(err as Error));
  }, [base]);

  if (!org) return null;
  const canEdit = org.role === 'owner' || org.role === 'admin';

  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('name') ?? '');
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await api.patch<{ organization: Organization }>(base, { name });
      setDetail((prev) => (prev ? { ...prev, organization: res.organization } : prev));
      setSaved(true);
      await reload();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Configurações</h1>
        </div>
      </div>

      <section className="panel" aria-labelledby="geral">
        <h2 id="geral">Geral</h2>
        {saved && <Notice>Nome atualizado.</Notice>}
        {error && !apiErr?.fieldError('name') && (
          <Notice kind="error">{errorMessage(error)}</Notice>
        )}
        {canEdit ? (
          <form onSubmit={rename} className="row" noValidate>
            <Field
              label="Nome da organização"
              name="name"
              required
              minLength={2}
              defaultValue={org.name}
              error={apiErr?.fieldError('name')}
            />
            <div className="field">
              <button type="submit" disabled={busy}>
                {busy ? 'Salvando…' : 'Salvar'}
              </button>
            </div>
          </form>
        ) : (
          <p>
            <strong>{org.name}</strong>
          </p>
        )}
        {detail && (
          <dl className="facts">
            <div>
              <dt>Identificador</dt>
              <dd className="mono">{detail.organization.slug}</dd>
            </div>
            <div>
              <dt>Criada em</dt>
              <dd>{formatDateTime(detail.organization.createdAt)}</dd>
            </div>
          </dl>
        )}
      </section>

      <section className="panel" aria-labelledby="assinatura">
        <h2 id="assinatura">Assinatura</h2>
        <p className="muted">Situação do acesso, plano e faturas da organização.</p>
        <a className="button-link secondary" href={billingPath(org.id)}>
          Ver assinatura
        </a>
      </section>

      {org.role === 'owner' && <CloseOrganization orgId={org.id} orgName={org.name} />}
    </>
  );
}
