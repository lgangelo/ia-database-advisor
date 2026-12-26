'use client';

import type { MeResponse, OrganizationWithRole } from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ResendVerification } from '@/components/ResendVerification';
import { AuthBrand } from '@/components/Brand';
import { Field, LoadFailed, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { INVITE_PATH } from '@/lib/invite';
import { pendingInvite } from '@/lib/link-token';
import { LAST_ORG_KEY, pickCurrentOrg } from '@/lib/workspace';

/**
 * Entrada do app. Quem já tem organização vai direto para a última aberta; quem ainda não tem
 * passa pelo passo a passo inicial (confirmar e-mail → criar organização → agente). Convite aberto neste navegador vem
 * antes de criar uma organização nova (T-154).
 */
export function Home() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .get<MeResponse>('/me')
      .then((res) => {
        const target = pickCurrentOrg(res, window.localStorage.getItem(LAST_ORG_KEY));
        if (target) window.location.replace(`/orgs/${target.organization.id}`);
        else if (res.memberships.length > 0) window.location.replace('/organizacoes');
        else if (res.user.emailVerified && pendingInvite()) window.location.replace(INVITE_PATH);
        else setMe(res);
      })
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);
  useEffect(load, [load]);

  // A confirmação abre em outra aba: ao voltar para esta, confere sozinho.
  const waiting = me !== null && !me.user.emailVerified;
  useEffect(() => {
    if (!waiting) return;
    const check = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [waiting, load]);

  if (error) {
    return (
      <main id="conteudo" className="narrow">
        <LoadFailed error={error} retry={load} leave={() => void logout()} />
      </main>
    );
  }
  if (!me) {
    return (
      <main id="conteudo">
        <p className="loading">Carregando…</p>
      </main>
    );
  }
  return <Onboarding me={me} />;
}

const STEPS = [
  { key: 'email', title: 'Confirmar e-mail', text: 'Garante que só você acessa a conta.' },
  { key: 'org', title: 'Criar a organização', text: 'O espaço da sua empresa, com a sua equipe.' },
  {
    key: 'agent',
    title: 'Instalar o agente',
    text: 'Coleta somente leitura, só conexões de saída.',
  },
  {
    key: 'diag',
    title: 'Ver o primeiro diagnóstico',
    text: 'O problema em palavras comuns, com as evidências.',
  },
] as const;

async function logout() {
  try {
    await api.post('/auth/logout');
  } catch {
    // Sessão já inválida.
  }
  window.location.assign('/entrar');
}

function Onboarding({ me }: { me: MeResponse }) {
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const verified = me.user.emailVerified;
  const current = verified ? 'org' : 'email';
  const firstName = me.user.name.trim().split(/\s+/)[0] ?? me.user.name;

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('name') ?? '');
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<OrganizationWithRole>('/orgs', { name });
      window.localStorage.setItem(LAST_ORG_KEY, res.organization.id);
      window.location.assign(`/orgs/${res.organization.id}`);
    } catch (err) {
      setError(err as Error);
      setBusy(false);
    }
  }

  const apiErr = error instanceof ApiError ? error : undefined;
  return (
    <main id="conteudo" className="onboarding">
      <div className="onboarding-top">
        <AuthBrand />
        <button type="button" className="secondary" onClick={logout}>
          Sair
        </button>
      </div>

      <div className="onboarding-grid">
        <div>
          <p className="eyebrow">Primeiros passos</p>
          <h1>Olá, {firstName}.</h1>
          <p className="muted onboarding-lead">
            Em poucos passos sua empresa passa a enxergar o que acontece nos bancos de dados.
          </p>
          <ol className="stepper">
            {STEPS.map((s, i) => {
              const done = s.key === 'email' && verified;
              const state = done ? 'done' : s.key === current ? 'current' : 'todo';
              return (
                <li
                  key={s.key}
                  className={`step step-${state}`}
                  aria-current={state === 'current' ? 'step' : undefined}
                >
                  <span className="step-mark" aria-hidden="true">
                    {done ? '✓' : i + 1}
                  </span>
                  <span className="step-text">
                    <span className="step-title">{s.title}</span>
                    <span className="step-desc">{s.text}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        </div>

        <section className="panel onboarding-card" aria-labelledby="passo-atual">
          {verified ? (
            <>
              <p className="eyebrow">Passo 2 de 4</p>
              <h2 id="passo-atual">Crie a organização da sua empresa</h2>
              <p className="muted">
                Você vira o proprietário e pode convidar a equipe depois. Dá para mudar o nome
                quando quiser.
              </p>
              <form onSubmit={create} noValidate>
                <Field
                  label="Nome da empresa"
                  name="name"
                  required
                  minLength={2}
                  autoFocus
                  placeholder="Ex.: Minha Empresa Ltda"
                  error={apiErr?.fieldError('name')}
                />
                <button type="submit" disabled={busy}>
                  {busy ? 'Criando…' : 'Criar organização'}
                </button>
              </form>
              {error && !apiErr?.fieldError('name') && (
                <Notice kind="error">{errorMessage(error)}</Notice>
              )}
              <p className="muted onboarding-note">
                Recebeu um convite? Abra o link do e-mail para entrar na organização que convidou
                você.
              </p>
            </>
          ) : (
            <>
              <p className="eyebrow">Passo 1 de 4</p>
              <h2 id="passo-atual">Confirme seu e-mail</h2>
              <p className="muted">
                Enviamos um link para <strong>{me.user.email}</strong>. Depois de confirmar, volte
                aqui para criar a organização.
              </p>
              <p className="actions-row">
                <button type="button" onClick={() => location.reload()}>
                  Já confirmei
                </button>
                <ResendVerification email={me.user.email} />
              </p>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
