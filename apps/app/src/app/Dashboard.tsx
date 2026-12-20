'use client';

import type { MeResponse, OrganizationWithRole } from '@advisor/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { ROLE_LABELS } from '@/lib/roles';

export function Dashboard() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<MeResponse>('/me')
      .then(setMe)
      .catch((err: unknown) => setLoadError(errorMessage(err)));
  }, []);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('name') ?? '');
    setBusy(true);
    setCreateError(null);
    try {
      const res = await api.post<OrganizationWithRole>('/orgs', { name });
      window.location.assign(`/orgs/${res.organization.id}`);
    } catch (err) {
      setCreateError(err as Error);
      setBusy(false);
    }
  }

  if (loadError) return <Notice kind="error">{loadError}</Notice>;
  if (!me) return <p className="loading">Carregando…</p>;
  const apiErr = createError instanceof ApiError ? createError : undefined;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Painel</p>
          <h1>Olá, {me.user.name}</h1>
          <p className="muted">{me.user.email}</p>
        </div>
      </div>
      {!me.user.emailVerified && (
        <Notice>
          Confirme seu e-mail pelo link que enviamos para {me.user.email} para criar organizações.
          Não recebeu ou o link expirou? <a href="/verificar-email">Enviar novo link</a>
        </Notice>
      )}

      <h2>Suas organizações</h2>
      {me.memberships.length === 0 ? (
        <p className="muted empty">
          Você ainda não participa de nenhuma organização. Crie uma ou peça um convite.
        </p>
      ) : (
        <ul className="cards">
          {me.memberships.map((m) => (
            <li key={m.organization.id}>
              {m.role === 'billing' ? (
                // O papel de faturamento não lê a organização; o faturamento ainda não existe (D-01).
                <div className="card-static">
                  <span className="card-title">{m.organization.name}</span>
                  <span className="role-chip">{ROLE_LABELS[m.role]}</span>
                  <span className="muted">Faturamento ainda não disponível.</span>
                </div>
              ) : (
                <a href={`/orgs/${m.organization.id}`}>
                  <span className="card-title">
                    {m.organization.name}
                    <span className="card-arrow" aria-hidden="true">
                      →
                    </span>
                  </span>
                  <span className="role-chip">{ROLE_LABELS[m.role]}</span>
                </a>
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="panel" aria-labelledby="nova-org">
        <h2 id="nova-org">Nova organização</h2>
        <form onSubmit={create} className="row" noValidate>
          <Field
            label="Nome da empresa"
            name="name"
            required
            minLength={2}
            error={apiErr?.fieldError('name')}
          />
          <div className="field">
            <button type="submit" disabled={busy || !me.user.emailVerified}>
              {busy ? 'Criando…' : 'Criar organização'}
            </button>
          </div>
        </form>
        {createError && !apiErr?.fieldError('name') && (
          <Notice kind="error">{errorMessage(createError)}</Notice>
        )}
      </section>
    </>
  );
}
