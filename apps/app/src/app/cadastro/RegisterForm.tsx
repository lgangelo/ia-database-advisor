'use client';

import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';

export function RegisterForm() {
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
      <Notice>
        Se o e-mail <strong>{sentTo}</strong> puder ser usado, você vai receber um link de
        confirmação. Abra o link para ativar a conta.
      </Notice>
    );
  }
  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <form onSubmit={submit} noValidate>
      {error && <Notice kind="error">{errorMessage(error)}</Notice>}
      <Field
        label="Nome"
        name="name"
        autoComplete="name"
        required
        error={apiErr?.fieldError('name')}
      />
      <Field
        label="E-mail"
        name="email"
        type="email"
        autoComplete="email"
        required
        error={apiErr?.fieldError('email')}
      />
      <Field
        label="Senha"
        name="password"
        type="password"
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
        Já tem conta? <a href="/entrar">Entrar</a>
      </p>
    </form>
  );
}
