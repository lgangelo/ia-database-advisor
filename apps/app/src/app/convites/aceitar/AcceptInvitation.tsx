'use client';

import type { InvitationPreview, MeResponse, OrganizationWithRole } from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { ResendVerification } from '@/components/ResendVerification';
import { Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { currentUser, fetchInvite, INVITE_PATH, inviteStep, inviteText } from '@/lib/invite';
import { forgetInvite, INVITATION_TOKEN_KEY, useLinkToken } from '@/lib/link-token';
import { ROLE_HINTS } from '@/lib/roles';

const LOGIN = `/entrar?convite=1&proximo=${encodeURIComponent(INVITE_PATH)}`;

/** Convite (T-154): diz quem convida e para onde, e leva quem não tem conta até o aceite. */
export function AcceptInvitation() {
  // Guardado no navegador: o caminho passa por cadastro, e-mail e login, e volta para cá.
  const token = useLinkToken(INVITATION_TOKEN_KEY);
  const [loaded, setLoaded] = useState<{
    invite: InvitationPreview;
    me: MeResponse | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** O convite não vale mais: não adianta tentar de novo. */
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    setError(null);
    try {
      const [invite, me] = await Promise.all([fetchInvite(token), currentUser()]);
      setLoaded({ invite, me });
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'INVITATION_INVALID' || err.status === 400)) {
        forgetInvite();
        setInvalid(true);
      } else setError(errorMessage(err));
    }
  }, [token]);
  useEffect(() => void load(), [load]);

  if (token === undefined) return <p className="loading">Carregando…</p>;
  if (!token || invalid) {
    return (
      <>
        <Notice kind="error">
          {invalid
            ? 'Este convite venceu, foi cancelado ou já foi usado. Peça um novo a quem convidou você.'
            : 'Link de convite incompleto. Abra de novo o link do e-mail.'}
        </Notice>
        <p>
          <a href="/">Ir para o início</a>
        </p>
      </>
    );
  }
  if (!loaded) {
    return error ? (
      <>
        <Notice kind="error">{error}</Notice>
        <button type="button" onClick={() => void load()}>
          Tentar de novo
        </button>
      </>
    ) : (
      <p className="loading">Abrindo o convite…</p>
    );
  }
  const { invite, me } = loaded;
  const step = inviteStep(invite, me);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<OrganizationWithRole>('/invitations/accept', { token });
      forgetInvite();
      window.location.assign(`/orgs/${res.organization.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function switchAccount() {
    setBusy(true);
    try {
      await api.post('/auth/logout');
    } catch {
      // Sessão já inválida.
    }
    window.location.assign(LOGIN);
  }

  // Aceitar exige um clique (e sessão): abrir o link não basta para entrar na organização.
  return (
    <>
      <p>
        <strong>{inviteText(invite)}</strong>
      </p>
      <p className="muted">
        {ROLE_HINTS[invite.role]} O convite é para {invite.email} e vale até{' '}
        {new Date(invite.expiresAt).toLocaleDateString('pt-BR')}.
      </p>
      {error && <Notice kind="error">{error}</Notice>}
      {step === 'choose' && (
        <div className="row">
          <a className="button-link" href="/cadastro?convite=1">
            Criar minha conta
          </a>
          <a className="button-link secondary" href={LOGIN}>
            Já tenho conta
          </a>
        </div>
      )}
      {step === 'wrong_account' && (
        <>
          <Notice kind="warning">
            Você está conectado como {me!.user.email}. Para aceitar, entre com {invite.email}.
          </Notice>
          <button type="button" disabled={busy} onClick={() => void switchAccount()}>
            Sair e entrar com a outra conta
          </button>
        </>
      )}
      {step === 'confirm_email' && (
        <>
          <Notice kind="warning">
            Falta confirmar seu e-mail. Abra o link que enviamos e volte para cá.
          </Notice>
          <div className="row">
            <button type="button" onClick={() => void load()}>
              Já confirmei
            </button>
            <ResendVerification email={invite.email} />
          </div>
        </>
      )}
      {step === 'accept' && (
        <button type="button" onClick={() => void accept()} disabled={busy}>
          {busy ? 'Entrando…' : `Entrar em ${invite.organizationName}`}
        </button>
      )}
      <p className="muted">
        Não esperava este convite?{' '}
        <button
          type="button"
          className="text-link"
          onClick={() => {
            forgetInvite();
            window.location.assign('/');
          }}
        >
          Agora não
        </button>
      </p>
    </>
  );
}
