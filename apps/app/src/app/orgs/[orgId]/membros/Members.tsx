'use client';

import type { Invitation, Member, OrganizationWithRole, Role } from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { useWorkspace } from '@/components/AppShell';
import { Field, Notice } from '@/components/ui';
import { allPages } from '@/lib/all-pages';
import { api, ApiError, errorMessage } from '@/lib/api';
import { assignableRoles, canManageMembers, ROLE_HINTS, ROLE_LABELS } from '@/lib/roles';

const INVITABLE: Role[] = ['admin', 'member', 'viewer', 'billing'];

/** Membros e convites da organização (convidar só para proprietário e administrador). */
export function Members() {
  const confirm = useConfirm();
  const ws = useWorkspace();
  const orgId = ws.org?.id ?? '';
  const [org, setOrg] = useState<OrganizationWithRole | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inviteRole, setInviteRole] = useState<Role>('member');
  /** Papel escolhido e ainda não salvo: a seta do teclado troca a opção, mas não o acesso. */
  const [draft, setDraft] = useState<{ id: string; role: Role } | null>(null);

  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const load = useCallback(async () => {
    try {
      const o = await api.get<OrganizationWithRole>(base);
      setOrg(o);
      setMembers(await allPages<Member>(`${base}/members`));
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

  useEffect(() => {
    if (window.location.hash === '#convidar') setInviteOpen(true);
  }, []);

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
      const sent = await api.post<Invitation>(`${base}/invitations`, {
        email: form.get('email'),
        role: form.get('role'),
      });
      formEl.reset();
      if (sent.emailQueued === false) {
        setNotice(null);
        setError(
          `O convite de ${sent.email} foi criado, mas o e-mail não saiu. Revogue o convite abaixo e envie de novo.`,
        );
      } else {
        setError(null);
        setNotice(`Convite enviado para ${sent.email}.`);
      }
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
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.organization.name}</p>
          <h1>Membros</h1>
          <p className="muted">
            {members.length} {members.length === 1 ? 'pessoa' : 'pessoas'} com acesso. Seu papel:{' '}
            <span className="role-chip">{ROLE_LABELS[org.role]}</span>
          </p>
        </div>
        {manage && (
          <button
            type="button"
            className={inviteOpen ? 'secondary' : undefined}
            aria-expanded={inviteOpen}
            aria-controls="convidar"
            onClick={() => setInviteOpen((v) => !v)}
          >
            {inviteOpen ? 'Fechar' : 'Convidar pessoa'}
          </button>
        )}
      </div>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      {manage && inviteOpen && (
        <section className="panel panel-accent" id="convidar" aria-labelledby="convidar-titulo">
          <h2 id="convidar-titulo">Convidar pessoa</h2>
          <p className="muted">A pessoa recebe um link por e-mail, válido por 7 dias.</p>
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
              <select
                id="role"
                name="role"
                value={inviteRole}
                aria-describedby="role-dica"
                onChange={(e) => setInviteRole(e.target.value as Role)}
              >
                {INVITABLE.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
              <span id="role-dica" className="muted">
                {ROLE_HINTS[inviteRole]}
              </span>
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
      )}

      <section className="panel panel-flush" aria-label="Lista de membros">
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
                    <td data-label="E-mail">{m.user.email}</td>
                    <td data-label="Papel">
                      {editable ? (
                        <div className="row">
                          <select
                            aria-label={`Papel de ${m.user.name}`}
                            value={draft?.id === m.membershipId ? draft.role : m.role}
                            disabled={busy}
                            onChange={(e) => {
                              const role = e.target.value as Role;
                              setDraft(role === m.role ? null : { id: m.membershipId, role });
                            }}
                          >
                            {roles.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                          </select>
                          {draft?.id === m.membershipId && (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const { role } = draft;
                                  void act(
                                    () => api.patch(`${base}/members/${m.membershipId}`, { role }),
                                    `${m.user.name} agora é ${ROLE_LABELS[role]}.`,
                                  ).then(() => setDraft(null));
                                }}
                              >
                                Salvar papel
                              </button>
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() => setDraft(null)}
                              >
                                Cancelar
                              </button>
                              <span className="muted" role="status">
                                {ROLE_HINTS[draft.role]}
                              </span>
                            </>
                          )}
                        </div>
                      ) : (
                        ROLE_LABELS[m.role]
                      )}
                    </td>
                    {manage && (
                      <td data-label="Ações">
                        {editable && (
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={async () => {
                              const ok = await confirm({
                                title: `Remover ${m.user.name} da organização?`,
                                effect:
                                  'A pessoa perde o acesso na hora. Os convites e os comandos de instalação que ela criou e ainda não foram usados deixam de valer.',
                                undo: 'Em parte. Você pode convidar a pessoa de novo, mas os convites e comandos dela precisam ser refeitos.',
                                affected: `${m.user.name}. Os outros membros e o monitoramento continuam iguais.`,
                                action: 'Remover pessoa',
                              });
                              if (ok) {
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
                        <td data-label="Papel">{ROLE_LABELS[i.role]}</td>
                        <td data-label="Expira em">
                          {new Date(i.expiresAt).toLocaleString('pt-BR')}
                        </td>
                        <td data-label="Ações">
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={async () => {
                              const ok = await confirm({
                                title: `Revogar o convite de ${i.email}?`,
                                effect: 'O link enviado por e-mail deixa de funcionar na hora.',
                                undo: 'Não para este link. Você pode enviar um convite novo.',
                                affected: `${i.email}, que ainda não entrou na organização.`,
                                action: 'Revogar convite',
                              });
                              if (!ok) return;
                              await act(
                                () => api.delete(`${base}/invitations/${i.id}`),
                                'Convite revogado.',
                              );
                            }}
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
    </>
  );
}
