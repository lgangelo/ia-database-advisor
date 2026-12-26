'use client';

import { type InputHTMLAttributes, type ReactNode, useState } from 'react';

export function Field({
  label,
  name,
  error,
  hint,
  ...input
}: {
  label: string;
  name: string;
  error?: string | undefined;
  hint?: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  const errId = `${name}-erro`;
  const hintId = `${name}-dica`;
  const describedBy =
    [error ? errId : null, hint ? hintId : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        name={name}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...input}
      />
      {hint && (
        <span id={hintId} className="muted">
          {hint}
        </span>
      )}
      {error && (
        <span id={errId} className="field-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** Senha com "Mostrar": quem digita uma frase longa precisa poder conferir. */
export function PasswordField(props: Omit<Parameters<typeof Field>[0], 'type'>) {
  const [shown, setShown] = useState(false);
  return (
    <div className="password-field">
      <Field
        {...props}
        type={shown ? 'text' : 'password'}
        spellCheck={false}
        autoCapitalize="none"
      />
      <button
        type="button"
        className="text-link"
        aria-pressed={shown}
        onClick={() => setShown((v) => !v)}
      >
        {shown ? 'Ocultar senha' : 'Mostrar senha'}
      </button>
    </div>
  );
}

export function Notice({
  kind = 'info',
  children,
}: {
  kind?: 'info' | 'warning' | 'error';
  children: ReactNode;
}) {
  return (
    <div
      className={kind === 'info' ? 'notice' : `notice ${kind}`}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      {/* Um só filho flex: texto, negrito e links fluem juntos (sem virar colunas). */}
      <div className="notice-body">{children}</div>
    </div>
  );
}

/** A conta não carregou: em vez de uma frase solta, dá para tentar de novo ou sair. */
export function LoadFailed(props: { error: string; retry: () => void; leave: () => void }) {
  return (
    <>
      <h1>Não conseguimos abrir sua conta</h1>
      <Notice kind="error">{props.error}</Notice>
      <div className="row">
        <button type="button" onClick={props.retry}>
          Tentar de novo
        </button>
        <button type="button" className="secondary" onClick={props.leave}>
          Sair
        </button>
      </div>
    </>
  );
}
