'use client';

import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';

export function ForgotPasswordForm() {
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password/forgot', { email: form.get('email') });
      setSent(true);
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  // Mensagem neutra: a mesma exista ou não uma conta com esse e-mail.
  if (sent) {
    return (
      <Notice>
        Se houver uma conta com esse e-mail, enviamos um link para definir uma nova senha. O link
        vale por 1 hora. <a href="/entrar">Voltar para entrar</a>
      </Notice>
    );
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <form onSubmit={submit} noValidate>
      <p className="muted">
        Informe o e-mail da sua conta. Enviaremos um link para definir uma nova senha.
      </p>
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <Field
        label="E-mail"
        name="email"
        type="email"
        autoComplete="email"
        required
        error={apiErr?.fieldError('email')}
      />
      <button type="submit" disabled={busy}>
        {busy ? 'Enviando…' : 'Enviar link'}
      </button>
      <p className="muted">
        Lembrou a senha? <a href="/entrar">Entrar</a>
      </p>
    </form>
  );
}
