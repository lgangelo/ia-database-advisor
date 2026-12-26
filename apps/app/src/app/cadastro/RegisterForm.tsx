'use client';

import { useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { ResendVerification } from '@/components/ResendVerification';
import { Field, Notice, PasswordField } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { INVITE_PATH, inviteText, usePendingInvite } from '@/lib/invite';

export function RegisterForm() {
  const invited = useSearchParams().get('convite') === '1';
  const invite = usePendingInvite(invited);
  const [typed, setTyped] = useState<string | null>(null);
  const [name, setName] = useState('');
  const email = typed ?? invite?.email ?? '';
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/register', {
        name: form.get('name'),
        email: form.get('email'),
        password: form.get('password'),
      });
      setSentTo(String(form.get('email')));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  if (sentTo) {
    // Mesma mensagem exista ou não a conta (a API não revela e-mails cadastrados).
    return (
      <>
        <Notice>
          Se o e-mail <strong>{sentTo}</strong> puder ser usado, você vai receber um link de
          confirmação, válido por 24 horas. Abra o link para ativar a conta
          {invite ? ` e depois entre: o convite de ${invite.organizationName} vai aparecer.` : '.'}
        </Notice>
        <p className="muted">Não chegou em alguns minutos? Confira a caixa de spam.</p>
        <div className="row">
          <ResendVerification email={sentTo} />
          <button type="button" className="secondary" onClick={() => setSentTo(null)}>
            Corrigir o e-mail
          </button>
        </div>
      </>
    );
  }
  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <form onSubmit={submit} noValidate>
      {invite && <Notice>{inviteText(invite)} Use o e-mail que recebeu o convite.</Notice>}
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <Field
        label="Nome"
        name="name"
        autoComplete="name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        required
        error={apiErr?.fieldError('name')}
      />
      <Field
        label="E-mail"
        name="email"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(e) => setTyped(e.target.value)}
        required
        error={apiErr?.fieldError('email')}
      />
      <PasswordField
        label="Senha"
        name="password"
        autoComplete="new-password"
        minLength={12}
        required
        hint="Mínimo de 12 caracteres. Uma frase longa é mais segura e mais fácil de lembrar."
        error={apiErr?.fieldError('password')}
      />
      <button type="submit" disabled={busy}>
        {busy ? 'Criando…' : 'Criar conta'}
      </button>
      <p className="muted">
        Já tem conta?{' '}
        <a
          href={
            invited ? `/entrar?convite=1&proximo=${encodeURIComponent(INVITE_PATH)}` : '/entrar'
          }
        >
          Entrar
        </a>
      </p>
    </form>
  );
}
