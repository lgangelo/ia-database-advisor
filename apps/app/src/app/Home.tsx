'use client';

import type { MeResponse, OrganizationWithRole } from '@advisor/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { AuthBrand } from '@/components/Brand';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { LAST_ORG_KEY, pickCurrentOrg } from '@/lib/workspace';

/**
 * Entrada do app. Quem já tem organização vai direto para a última aberta; quem ainda não tem
 * passa pelo passo a passo inicial (confirmar e-mail → criar organização → agente, em breve).
 */
export function Home() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<MeResponse>('/me')
      .then((res) => {
        const target = pickCurrentOrg(res, window.localStorage.getItem(LAST_ORG_KEY));
        if (target) window.location.replace(`/orgs/${target.organization.id}`);
        else if (res.memberships.length > 0) window.location.replace('/organizacoes');
        else setMe(res);
      })
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);

  if (error) {
    return (
      <main id="conteudo" className="narrow">
        <Notice kind="error">{error}</Notice>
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
    soon: true,
  },
  {
    key: 'diag',
    title: 'Ver o primeiro diagnóstico',
    text: 'Achados com evidências e explicação clara.',
    soon: true,
  },
] as const;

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

  async function logout() {
    try {
      await api.post('/auth/logout');
    } catch {
      // Sessão já inválida.
    }
    window.location.assign('/entrar');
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
          <h1>Bem-vindo, {firstName}.</h1>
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
                    <span className="step-title">
                      {s.title}
                      {'soon' in s && <span className="soon">em breve</span>}
                    </span>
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
                <a className="button-link" href="/verificar-email">
                  Enviar novo link
                </a>
                <button type="button" className="secondary" onClick={() => location.reload()}>
                  Já confirmei
                </button>
              </p>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
