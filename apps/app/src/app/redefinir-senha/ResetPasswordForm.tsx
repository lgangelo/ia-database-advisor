'use client';

import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useLinkToken } from '@/lib/link-token';

export function ResetPasswordForm() {
  const token = useLinkToken();
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);

  if (token === undefined) return <p className="loading">Carregando…</p>;
  if (!token) {
    return (
      <Notice kind="error">
        Link incompleto. Abra o link do e-mail novamente ou{' '}
        <a href="/esqueci-senha">peça um novo link</a>.
      </Notice>
    );
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const password = String(form.get('password') ?? '');
    if (password !== String(form.get('confirm') ?? '')) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password/reset', { token, password });
      window.location.assign('/entrar?senha=redefinida');
    } catch (err) {
      setError(err as Error);
      setBusy(false);
    }
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  const tokenInvalid = apiErr?.code === 'AUTH_TOKEN_INVALID';
  return (
    <form onSubmit={submit} noValidate>
      {error && (
        <Notice kind="error">
          {errorMessage(error)}
          {tokenInvalid && (
            <>
              {' '}
              <a href="/esqueci-senha">Pedir um novo link</a>.
            </>
          )}
        </Notice>
      )}
      <Field
        label="Nova senha"
        name="password"
        type="password"
        autoComplete="new-password"
        required
        minLength={12}
        hint="Mínimo de 12 caracteres. Uma frase longa é mais segura e mais fácil de lembrar."
        error={apiErr?.fieldError('password')}
      />
      <Field
        label="Confirme a nova senha"
        name="confirm"
        type="password"
        autoComplete="new-password"
        required
        error={mismatch ? 'As senhas não conferem.' : undefined}
      />
      <p className="muted">Ao salvar, todas as sessões abertas da sua conta serão encerradas.</p>
      <button type="submit" disabled={busy}>
        {busy ? 'Salvando…' : 'Salvar nova senha'}
      </button>
    </form>
  );
}
