'use client';

import type { Invitation, Member, OrganizationWithRole, Page, Role } from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { assignableRoles, canManageMembers, ROLE_LABELS } from '@/lib/roles';
import { CloseOrganization } from './CloseOrganization';

const INVITABLE: Role[] = ['admin', 'member', 'viewer', 'billing'];

export function OrgDetail({ orgId }: { orgId: string }) {
  const [org, setOrg] = useState<OrganizationWithRole | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const load = useCallback(async () => {
    try {
      const o = await api.get<OrganizationWithRole>(base);
      setOrg(o);
      const m = await api.get<Page<Member>>(`${base}/members?limit=100`);
      setMembers(m.items);
      if (canManageMembers(o.role)) {
        setInvitations((await api.get<{ items: Invitation[] }>(`${base}/invitations`)).items);
      }
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Organização não encontrada.'
          : errorMessage(err),
      );
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    setInviteError(null);
    setBusy(true);
    try {
      await api.post(`${base}/invitations`, { email: form.get('email'), role: form.get('role') });
      formEl.reset();
      setNotice(`Convite enviado para ${String(form.get('email'))}.`);
      await load();
    } catch (err) {
      setInviteError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  if (error && !org) return <Notice kind="error">{error}</Notice>;
  if (!org) return <p className="loading">Carregando…</p>;
  const manage = canManageMembers(org.role);
  const roles = assignableRoles(org.role);
  const inviteApiErr = inviteError instanceof ApiError ? inviteError : undefined;

  return (
    <>
      <nav aria-label="Trilha" className="breadcrumb">
        <ol>
          <li>
            <a href="/">Organizações</a>
          </li>
          <li aria-current="page">{org.organization.name}</li>
        </ol>
      </nav>
      <div className="page-head">
        <div>
          <h1>{org.organization.name}</h1>
          <p className="muted">
            Seu papel: <span className="role-chip">{ROLE_LABELS[org.role]}</span>
          </p>
        </div>
      </div>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      <section className="panel" aria-labelledby="membros">
        <h2 id="membros">Membros</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Nome</th>
                <th scope="col">E-mail</th>
                <th scope="col">Papel</th>
                {manage && <th scope="col">Ações</th>}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => {
                // Admin não mexe em owner (a API também recusa).
                const editable = manage && (org.role === 'owner' || m.role !== 'owner');
                return (
                  <tr key={m.membershipId}>
                    <td>{m.user.name}</td>
                    <td>{m.user.email}</td>
                    <td>
                      {editable ? (
                        <select
                          aria-label={`Papel de ${m.user.name}`}
                          value={m.role}
                          disabled={busy}
                          onChange={(e) =>
                            act(
                              () =>
                                api.patch(`${base}/members/${m.membershipId}`, {
                                  role: e.target.value,
                                }),
                              `Papel de ${m.user.name} atualizado.`,
                            )
                          }
                        >
                          {roles.map((r) => (
                            <option key={r} value={r}>
                              {ROLE_LABELS[r]}
                            </option>
                          ))}
                        </select>
                      ) : (
                        ROLE_LABELS[m.role]
                      )}
                    </td>
                    {manage && (
                      <td>
                        {editable && (
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(`Remover ${m.user.name} da organização?`)) {
                                void act(
                                  () => api.delete(`${base}/members/${m.membershipId}`),
                                  `${m.user.name} removido.`,
                                );
                              }
                            }}
                          >
                            Remover
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {manage && (
        <>
          <section className="panel" aria-labelledby="convidar">
            <h2 id="convidar">Convidar pessoa</h2>
            <form onSubmit={invite} className="row" noValidate>
              <Field
                label="E-mail"
                name="email"
                type="email"
                required
                error={inviteApiErr?.fieldError('email')}
              />
              <div className="field">
                <label htmlFor="role">Papel</label>
                <select id="role" name="role" defaultValue="member">
                  {INVITABLE.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <button type="submit" disabled={busy}>
                  Enviar convite
                </button>
              </div>
            </form>
            {inviteError && !inviteApiErr?.fieldError('email') && (
              <Notice kind="error">{errorMessage(inviteError)}</Notice>
            )}
          </section>

          <section className="panel" aria-labelledby="pendentes">
            <h2 id="pendentes">Convites pendentes</h2>
            {invitations.length === 0 ? (
              <p className="muted">Nenhum convite pendente.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">E-mail</th>
                      <th scope="col">Papel</th>
                      <th scope="col">Expira em</th>
                      <th scope="col">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invitations.map((i) => (
                      <tr key={i.id}>
                        <td>{i.email}</td>
                        <td>{ROLE_LABELS[i.role]}</td>
                        <td>{new Date(i.expiresAt).toLocaleString('pt-BR')}</td>
                        <td>
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={() =>
                              act(
                                () => api.delete(`${base}/invitations/${i.id}`),
                                'Convite revogado.',
                              )
                            }
                          >
                            Revogar
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
      {org.role === 'owner' && (
        <CloseOrganization orgId={org.organization.id} orgName={org.organization.name} />
      )}
    </>
  );
}
