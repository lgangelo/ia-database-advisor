'use client';

import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';

/** Pede um novo link de verificação (link expirado ou e-mail perdido). Resposta neutra. */
export function ResendVerificationForm() {
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/verify-email/resend', { email: form.get('email') });
      setSent(true);
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <Notice>
        Se houver uma conta ainda não confirmada com esse e-mail, enviamos um novo link. Ele vale
        por 24 horas.
      </Notice>
    );
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <form onSubmit={submit} noValidate>
      <p className="muted">Receba um novo link de confirmação no seu e-mail.</p>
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
        {busy ? 'Enviando…' : 'Enviar novo link'}
      </button>
    </form>
  );
}
