'use client';

import { useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useLinkToken } from '@/lib/link-token';
import { ResendVerificationForm } from './ResendVerificationForm';

export function VerifyEmail() {
  const token = useLinkToken();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    // O token é de uso único: evita a segunda chamada do StrictMode em desenvolvimento.
    if (!token || started.current) return;
    started.current = true;
    api
      .post('/auth/verify-email', { token })
      .then(() => window.location.assign('/entrar?verificado=1'))
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [token]);

  if (token === undefined) return <p className="loading">Confirmando seu e-mail…</p>;
  // Sem token: a pessoa veio pedir um novo link (ex.: pelo aviso do painel).
  if (!token) return <ResendVerificationForm />;
  return error ? (
    <>
      <Notice kind="error">{error}</Notice>
      <ResendVerificationForm />
    </>
  ) : (
    <p className="loading">Confirmando seu e-mail…</p>
  );
}
