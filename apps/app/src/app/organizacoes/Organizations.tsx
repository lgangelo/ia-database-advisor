'use client';

import type {
  ClosedOrganization,
  ListClosedOrganizationsResponse,
  MeResponse,
  Organization,
  OrganizationWithRole,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { billingPath } from '@/lib/billing';
import { formatDateTime } from '@/lib/device';
import { ORG_STATUS_LABELS, ROLE_LABELS } from '@/lib/roles';

/** Lista de organizações do usuário, encerradas (para reabrir) e criação de uma nova. */
export function Organizations() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState<ClosedOrganization[]>([]);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  // "+ Nova organização" no seletor do menu aponta para /organizacoes#nova.
  useEffect(() => {
    const sync = () => {
      if (window.location.hash === '#nova') setCreateOpen(true);
    };
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const load = useCallback(async () => {
    try {
      setMe(await api.get<MeResponse>('/me'));
      setClosed((await api.get<ListClosedOrganizationsResponse>('/closed-orgs')).items);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function reopen(c: ClosedOrganization) {
    setBusy(true);
    setReopenError(null);
    try {
      await api.post(`/closed-orgs/${encodeURIComponent(c.organization.id)}/reopen`);
      window.location.assign(`/orgs/${c.organization.id}`);
    } catch (err) {
      setReopenError(errorMessage(err));
      setBusy(false);
    }
  }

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
  // Sem nenhuma organização, criar é o próximo passo: o formulário fica sempre aberto.
  const noOrgs = me.memberships.length === 0;
  const showCreate = createOpen || noOrgs;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Conta</p>
          <h1>Organizações</h1>
          <p className="muted">
            Empresas em que você participa. Cada uma tem seus membros e dados.
          </p>
        </div>
        {!noOrgs && (
          <button
            type="button"
            className={showCreate ? 'secondary' : undefined}
            aria-expanded={showCreate}
            aria-controls="nova"
            onClick={() => setCreateOpen((v) => !v)}
          >
            {showCreate ? 'Fechar' : 'Nova organização'}
          </button>
        )}
      </div>
      {!me.user.emailVerified && (
        <Notice>
          Confirme seu e-mail pelo link que enviamos para {me.user.email} para criar organizações.
          Não recebeu ou o link expirou? <a href="/verificar-email">Enviar novo link</a>
        </Notice>
      )}

      {showCreate && (
        <section className="panel panel-accent" id="nova" aria-labelledby="nova-org">
          <h2 id="nova-org">Nova organização</h2>
          <form onSubmit={create} className="row" noValidate>
            <Field
              label="Nome da empresa"
              name="name"
              required
              minLength={2}
              autoFocus={!noOrgs}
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
      )}

      {noOrgs ? (
        <p className="muted empty">
          Você ainda não participa de nenhuma organização. Crie uma ou peça um convite.
        </p>
      ) : (
        <ul className="cards">
          {me.memberships.map((m) => (
            <li key={m.organization.id}>
              {m.role === 'billing' ? (
                // O papel Financeiro não lê a organização: vai direto para a assinatura.
                <a href={billingPath(m.organization.id)}>
                  <span className="card-title">
                    {m.organization.name}
                    <span className="card-arrow" aria-hidden="true">
                      →
                    </span>
                  </span>
                  <span className="card-chips">
                    <OrgStatus status={m.organization.status} />
                    <span className="role-chip">{ROLE_LABELS[m.role]}</span>
                  </span>
                  <span className="muted">Assinatura e faturas</span>
                </a>
              ) : (
                <a href={`/orgs/${m.organization.id}`}>
                  <span className="card-title">
                    {m.organization.name}
                    <span className="card-arrow" aria-hidden="true">
                      →
                    </span>
                  </span>
                  <span className="card-chips">
                    <OrgStatus status={m.organization.status} />
                    <span className="role-chip">{ROLE_LABELS[m.role]}</span>
                  </span>
                </a>
              )}
            </li>
          ))}
        </ul>
      )}

      {closed.length > 0 && (
        <section className="panel" aria-labelledby="encerradas">
          <h2 id="encerradas">Organizações encerradas</h2>
          <p className="muted">
            Bloqueadas para todos os membros. Os dados são apagados de vez na data indicada; até lá,
            você pode reabrir.
          </p>
          {reopenError && <Notice kind="error">{reopenError}</Notice>}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Organização</th>
                  <th scope="col">Situação</th>
                  <th scope="col">Encerrada em</th>
                  <th scope="col">Apagada em</th>
                  <th scope="col">Ações</th>
                </tr>
              </thead>
              <tbody>
                {closed.map((c) => (
                  <tr key={c.organization.id}>
                    <td>{c.organization.name}</td>
                    <td data-label="Situação">
                      <OrgStatus status="closed" />
                    </td>
                    <td data-label="Encerrada em">{formatDateTime(c.closedAt)}</td>
                    <td data-label="Apagada em">{formatDateTime(c.purgeAfter)}</td>
                    <td data-label="Ações">
                      <button className="secondary" disabled={busy} onClick={() => reopen(c)}>
                        Reabrir
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

function OrgStatus({ status }: { status: Organization['status'] }) {
  return (
    <span className={`status-chip status-chip-${status}`}>
      <span className="visually-hidden">Status: </span>
      {ORG_STATUS_LABELS[status]}
    </span>
  );
}
