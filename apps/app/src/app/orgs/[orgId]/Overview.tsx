'use client';

import type {
  AgentSummary,
  FindingsCounts,
  GlobalDashboard,
  Member,
  OnboardingResponse,
} from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { HealthSummary } from '@/components/overview/HealthSummary';
import { Notice } from '@/components/ui';
import { allPages } from '@/lib/all-pages';
import { api, errorMessage } from '@/lib/api';
import { ROLE_LABELS, canManageMembers } from '@/lib/roles';
import { findingsNote } from '@/lib/findings';
import { progressOf, STEP_TEXT } from '@/lib/onboarding';
import { type FindingsList, type OrgSummary, summarize } from '@/lib/summary';
import { inviteSkippedKey, inviteStepState } from '@/lib/workspace';

const POLL_MS = 30_000;

/**
 * Visão geral da organização. Até a primeira coleta, os próximos passos; depois dela, a situação
 * dos bancos. Números só quando vêm da API; sem dado, "—" (nunca inventados).
 */
export function Overview() {
  const { org } = useWorkspace();
  const orgId = org?.id;
  /** undefined = ainda não sabemos; evita mostrar uma tela e trocar por outra. */
  const [completed, setCompleted] = useState<boolean | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!orgId) return;
    let live = true;
    setCompleted(undefined);
    setFailure(null);
    api
      .get<OnboardingResponse>(`/orgs/${encodeURIComponent(orgId)}/onboarding`)
      .then((o) => live && setCompleted(o.completed))
      // Falha não é "cliente novo": quem já monitora não pode cair nos primeiros passos.
      .catch((err) => live && setFailure(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [orgId, attempt]);

  if (!org) return null;
  if (failure) {
    return (
      <Notice kind="error">
        Não foi possível abrir a visão geral: {failure}{' '}
        <button type="button" className="secondary" onClick={() => setAttempt((n) => n + 1)}>
          Tentar de novo
        </button>
      </Notice>
    );
  }
  if (completed === undefined) return <p className="loading">Carregando…</p>;
  return completed ? <MonitoringOverview key={org.id} /> : <GettingStarted />;
}

/** Depois dos primeiros passos: está tudo bem, o que olhar primeiro e como está cada banco. */
function MonitoringOverview() {
  const { org } = useWorkspace();
  const orgId = org?.id;
  const [summary, setSummary] = useState<OrgSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  useEffect(() => {
    if (!orgId) return;
    let live = true;
    const base = `/orgs/${encodeURIComponent(orgId)}`;
    const load = async () => {
      const list = (state: string) =>
        api.get<FindingsList>(`${base}/findings?state=${state}&limit=100`).catch(() => null);
      try {
        const [data, open, resolved, agents] = await Promise.all([
          api.get<GlobalDashboard>(`${base}/dashboard?range=15m`),
          list('open'),
          list('resolved'),
          api.get<{ items: AgentSummary[] }>(`${base}/agents`).catch(() => null),
        ]);
        if (!live) return;
        setSummary(summarize(data, open, resolved, agents?.items ?? null));
        setUpdatedAt(new Date());
        setError(null);
      } catch (err) {
        if (!live) return;
        // Resumo antigo não fica na tela dizendo que está tudo certo, mas problema já visto não some.
        setSummary((s) => (s && (s.level === 'problem' || s.level === 'attention') ? s : null));
        setError(errorMessage(err));
      }
    };
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [orgId]);

  if (!org) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Visão geral</p>
          <h1>{org.name}</h1>
        </div>
      </div>
      {error && (
        <Notice kind="error">
          {error}
          {summary && updatedAt && (
            <>
              {' '}
              Abaixo, a situação às {updatedAt.toLocaleTimeString('pt-BR')}, que pode ter mudado.
            </>
          )}{' '}
          Tentamos de novo a cada {POLL_MS / 1000} segundos.
        </Notice>
      )}
      {summary ? (
        <HealthSummary summary={summary} base={`/orgs/${encodeURIComponent(org.id)}`} />
      ) : (
        !error && <p className="loading">Carregando…</p>
      )}
      <p className="muted">Atualiza sozinho a cada {POLL_MS / 1000} segundos.</p>
    </>
  );
}

function GettingStarted() {
  const { org } = useWorkspace();
  const [members, setMembers] = useState<number | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [findings, setFindings] = useState<FindingsCounts | null>(null);
  const [onboarding, setOnboarding] = useState<OnboardingResponse | null>(null);

  useEffect(() => {
    if (!org) return;
    setSkipped(localStorage.getItem(inviteSkippedKey(org.id)) === '1');
    allPages<Member>(`/orgs/${encodeURIComponent(org.id)}/members`)
      .then((all) => setMembers(all.length))
      .catch(() => setMembers(null));
    api
      .get<{ items: AgentSummary[] }>(`/orgs/${encodeURIComponent(org.id)}/agents`)
      .then((res) => setAgents(res.items.filter((a) => a.status !== 'revoked')))
      .catch(() => setAgents(null));
    api
      .get<OnboardingResponse>(`/orgs/${encodeURIComponent(org.id)}/onboarding`)
      .then(setOnboarding)
      .catch(() => setOnboarding(null));
    api
      .get<FindingsCounts>(`/orgs/${encodeURIComponent(org.id)}/findings/counts`)
      .then(setFindings)
      .catch(() => setFindings(null));
  }, [org]);

  if (!org) return null;
  const base = `/orgs/${encodeURIComponent(org.id)}`;
  const manage = canManageMembers(org.role);
  const invite = inviteStepState(members, skipped);

  function inviteLater() {
    if (!org) return;
    localStorage.setItem(inviteSkippedKey(org.id), '1');
    setSkipped(true);
  }

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Visão geral</p>
          <h1>{org.name}</h1>
          <p className="muted">
            Seu papel: <span className="role-chip">{ROLE_LABELS[org.role]}</span>
          </p>
        </div>
      </div>

      <ul className="stats" aria-label="Resumo">
        <li className="stat">
          <span className="stat-label">Servidores online</span>
          {agents && agents.length > 0 ? (
            <span className="stat-value">
              {agents.filter((a) => a.status === 'online').length} de {agents.length}
            </span>
          ) : (
            <span className="stat-value is-empty">—</span>
          )}
          <a className="stat-note" href={`${base}/servidores`}>
            {agents && agents.length > 0 ? 'Ver servidores →' : 'Cadastrar servidor →'}
          </a>
        </li>
        <li className="stat">
          <span className="stat-label">Problemas abertos</span>
          {findings ? (
            <span className="stat-value">{findings.open}</span>
          ) : (
            <span className="stat-value is-empty">—</span>
          )}
          <a className="stat-note" href={`${base}/diagnosticos`}>
            {findingsNote(findings, agents)}
          </a>
        </li>
        <li className="stat">
          <span className="stat-label">Membros</span>
          <span className="stat-value">{members ?? '…'}</span>
          <a className="stat-note" href={`${base}/membros`}>
            {manage ? 'Gerenciar membros →' : 'Ver membros →'}
          </a>
        </li>
      </ul>

      <section className="panel" aria-labelledby="proximos">
        <h2 id="proximos">Próximos passos</h2>
        <ol className="checklist">
          <li className="is-done">
            <span className="check" aria-hidden="true">
              ✓
            </span>
            <span>
              <strong>Organização criada</strong>
              <span className="muted">O espaço da sua empresa está pronto.</span>
            </span>
          </li>
          <li
            className={
              invite === 'done' ? 'is-done' : invite === 'skipped' ? 'is-skipped' : undefined
            }
          >
            <span className="check" aria-hidden="true">
              {invite === 'done' ? '✓' : invite === 'skipped' ? '–' : '2'}
            </span>
            <span>
              <strong>Convidar a equipe</strong>
              <span className="muted">
                {invite === 'skipped'
                  ? 'Deixado para depois. Dá para convidar a qualquer momento em Membros.'
                  : 'DBAs, desenvolvedores e gestores, cada um com o papel certo. Opcional.'}
              </span>
            </span>
            {manage && invite === 'pending' && (
              <span className="checklist-actions">
                <button type="button" className="text-link" onClick={inviteLater}>
                  Fazer depois
                </button>
                <a className="button-link" href={`${base}/membros#convidar`}>
                  Convidar
                </a>
              </span>
            )}
            {manage && invite === 'skipped' && (
              <a className="button-link" href={`${base}/membros#convidar`}>
                Convidar agora
              </a>
            )}
          </li>
          <li className={onboarding?.completed ? 'is-done' : undefined}>
            <span className="check" aria-hidden="true">
              {onboarding?.completed ? '✓' : '3'}
            </span>
            <span>
              <strong>Instalar o agente e receber a primeira coleta</strong>
              <span className="muted">
                {onboarding === null
                  ? 'Servidor, agente, banco e permissões, conferidos no que já existe.'
                  : onboarding.completed
                    ? 'Primeira coleta válida recebida.'
                    : `${progressOf(onboarding).done} de ${progressOf(onboarding).total} passos. Próximo: ${onboarding.current ? STEP_TEXT[onboarding.current].title.toLowerCase() : ''}.`}
              </span>
            </span>
            <a className="button-link" href={`${base}/primeiros-passos`}>
              {onboarding?.completed ? 'Ver situação' : 'Continuar'}
            </a>
          </li>
          <li className={findings?.lastSeenAt ? 'is-done' : undefined}>
            <span className="check" aria-hidden="true">
              {findings?.lastSeenAt ? '✓' : '4'}
            </span>
            <span>
              <strong>Ver o primeiro diagnóstico</strong>
              <span className="muted">
                Problemas com evidências, encontrados a partir das métricas que o agente envia.
              </span>
            </span>
            <a className="button-link" href={`${base}/diagnosticos`}>
              Ver diagnósticos
            </a>
          </li>
        </ol>
      </section>
    </>
  );
}
