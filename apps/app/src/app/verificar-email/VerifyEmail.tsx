'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';

export function VerifyEmail() {
  const token = useSearchParams().get('token');
  const [error, setError] = useState<string | null>(
    token ? null : 'Link incompleto. Abra o link do e-mail novamente.',
  );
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

  return error ? (
    <Notice kind="error">{error}</Notice>
  ) : (
    <p className="loading">Confirmando seu e-mail…</p>
  );
}
