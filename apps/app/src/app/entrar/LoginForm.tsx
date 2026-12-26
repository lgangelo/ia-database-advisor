'use client';

import { useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Field, Notice, PasswordField } from '@/components/ui';
import { api, ApiError, errorMessage, safeNext } from '@/lib/api';
import { inviteText, usePendingInvite } from '@/lib/invite';

export function LoginForm() {
  const params = useSearchParams();
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [busy, setBusy] = useState(false);
  const invited = params.get('convite') === '1';
  const invite = usePendingInvite(invited);
  const [typed, setTyped] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/login', { email: form.get('email'), password: form.get('password') });
      window.location.assign(safeNext(params.get('proximo')));
    } catch (err) {
      setError(err as Error);
      setBusy(false);
    }
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <form onSubmit={submit} noValidate>
      {params.get('verificado') === '1' && <Notice>E-mail confirmado. Agora é só entrar.</Notice>}
      {params.get('senha') === 'redefinida' && (
        <Notice>Senha redefinida. Entre com a nova senha.</Notice>
      )}
      {invite && <Notice>{inviteText(invite)} Entre para aceitar.</Notice>}
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <Field
        label="E-mail"
        name="email"
        type="email"
        autoComplete="email"
        value={typed ?? invite?.email ?? ''}
        onChange={(e) => setTyped(e.target.value)}
        required
        error={apiErr?.fieldError('email')}
      />
      <PasswordField label="Senha" name="password" autoComplete="current-password" required />
      <button type="submit" disabled={busy}>
        {busy ? 'Entrando…' : 'Entrar'}
      </button>
      <p className="muted">
        <a href="/esqueci-senha">Esqueci minha senha</a>
      </p>
      <p className="muted">
        Não tem conta? <a href={invited ? '/cadastro?convite=1' : '/cadastro'}>Criar conta</a>
      </p>
    </form>
  );
}
