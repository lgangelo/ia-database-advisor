'use client';

import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';

/** Novo link de confirmação com um clique, sem digitar o e-mail outra vez. Resposta neutra. */
export function ResendVerification({ email }: { email: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  async function send() {
    setState('busy');
    setError(null);
    try {
      await api.post('/auth/verify-email/resend', { email });
      setState('sent');
    } catch (err) {
      setError(errorMessage(err));
      setState('idle');
    }
  }
  return (
    <>
      <button
        type="button"
        className="secondary"
        disabled={state === 'busy'}
        onClick={() => void send()}
      >
        {state === 'busy'
          ? 'Enviando…'
          : state === 'sent'
            ? 'Enviar outra vez'
            : 'Enviar novo link'}
      </button>
      <span className="muted" role="status">
        {state === 'sent' ? 'Link novo pedido. Confira também a caixa de spam.' : (error ?? '')}
      </span>
    </>
  );
}
