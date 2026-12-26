'use client';

import {
  type AgentSummary,
  type InstanceLiveStatus,
  type OnboardingResponse,
  supportedEngine,
} from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import {
  InstallCommand,
  type IssuedCommand,
  issueCommand,
  ServerForm,
} from '@/components/agents/InstallCommand';
import { GrantSteps, InstanceForm } from '@/components/instances/InstanceSetup';
import { Notice } from '@/components/ui';
import { AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import { api, errorMessage } from '@/lib/api';
import { rememberOnboardingDone } from '@/lib/onboarding-nav';
import { connectionText, progressOf, STEP_TEXT, stepState } from '@/lib/onboarding';

const POLL_MS = 10_000;

/**
 * Primeiros passos (E08-01, E08-02, E08-04, E08-05). Tudo vem da API, derivado do estado real:
 * o fluxo retoma sozinho no primeiro passo não cumprido. Pré-cadastro e comando de instalação
 * são os da tela Servidores (E09-18); aqui não há nenhum dado de exemplo.
 */
export function Onboarding() {
  const { org } = useWorkspace();
  const orgId = org?.id;
  const [data, setData] = useState<OnboardingResponse | null>(null);
  // Versão de cada agente: decide se a tela oferece o db setup (T-122). Sem ela, passos manuais.
  const [agents, setAgents] = useState<readonly AgentSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Comando na tela até o agente se conectar ou a pessoa fechar; não volta depois de recarregar. */
  const [issued, setIssued] = useState<IssuedCommand | null>(null);
  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  const load = useCallback(async () => {
    if (!base) return;
    try {
      const next = await api.get<OnboardingResponse>(`${base}/onboarding`);
      setData(next);
      if (orgId) rememberOnboardingDone(orgId, next.completed);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
    try {
      setAgents((await api.get<{ items: AgentSummary[] }>(`${base}/agents`)).items);
    } catch {
      // Só a versão do agente se perde: a tela segue com os passos manuais.
    }
  }, [base, orgId]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  if (!org) return null;
  const manage = canManageAgents(org.role);
  const waiting = data?.current === 'server_registered' || data?.current === 'agent_installed';
  const progress = data ? progressOf(data) : null;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Primeiros passos</h1>
          <p className="muted">
            Do servidor até os primeiros dados do seu banco. Pode sair e voltar: a tela continua de
            onde você parou.
          </p>
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!data ? (
        !error && <p className="loading">Carregando…</p>
      ) : (
        <>
          {data.completed ? (
            <Notice>
              <strong>Tudo pronto.</strong> Os primeiros dados chegaram{' '}
              <time dateTime={data.completedAt ?? undefined}>{timeAgo(data.completedAt)}</time>.{' '}
              <a href={`${base}/painel`}>Abrir o painel →</a>
            </Notice>
          ) : (
            progress && (
              <p className="muted" aria-live="polite">
                {progress.done} de {progress.total} passos concluídos.
              </p>
            )
          )}

          {issued && waiting && <InstallCommand issued={issued} onClose={() => setIssued(null)} />}
          {data.current && (
            <CurrentStep
              data={data}
              agents={agents}
              base={base}
              manage={manage}
              issued={issued !== null && waiting}
              onIssued={(c) => {
                setIssued(c);
                void load();
              }}
              onChange={() => void load()}
            />
          )}

          <section className="panel" aria-labelledby="passos-titulo">
            <h2 id="passos-titulo">O caminho todo</h2>
            <ol className="checklist">
              {data.steps.map((s, i) => {
                const st = stepState(data, s.key);
                return (
                  <li
                    key={s.key}
                    className={
                      st === 'done' ? 'is-done' : st === 'current' ? 'is-current' : undefined
                    }
                    aria-current={st === 'current' ? 'step' : undefined}
                  >
                    <span className="check" aria-hidden="true">
                      {st === 'done' ? '✓' : i + 1}
                    </span>
                    <span>
                      <strong>{STEP_TEXT[s.key].title}</strong>
                      <span className="muted">
                        {st === 'done' && s.at ? (
                          <>
                            Feito <time dateTime={s.at}>{timeAgo(s.at)}</time>.
                          </>
                        ) : (
                          STEP_TEXT[s.key].hint
                        )}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </section>

          {data.instances.length > 0 && <LiveStatus data={data} base={base} />}
          <p className="muted">O estado se atualiza sozinho a cada {POLL_MS / 1000} segundos.</p>
        </>
      )}
    </>
  );
}

/** O que fazer agora, no passo onde o fluxo parou (E08-05). */
function CurrentStep(props: {
  data: OnboardingResponse;
  agents: readonly AgentSummary[];
  base: string;
  manage: boolean;
  /** Há um comando na tela. */
  issued: boolean;
  onIssued: (c: IssuedCommand) => void;
  onChange: () => void;
}) {
  const { data, base, manage } = props;
  const servers = `${base}/servidores`;
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  async function newCommand(a: { id: string; name: string; os: 'linux' | 'windows' }) {
    setBusy(a.id);
    setFailed(null);
    try {
      props.onIssued(await issueCommand(base, a));
    } catch (err) {
      setFailed(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  switch (data.current) {
    case 'server_registered':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">Agora: cadastrar o servidor</h2>
          <p className="muted">
            Dê um nome ao servidor onde o banco roda, ou a uma máquina que alcance o banco pela
            rede. O comando de instalação aparece aqui em seguida, com uma mensagem pronta para você
            repassar, se outra pessoa cuida do servidor.
          </p>
          {manage ? (
            <ServerForm base={base} onIssued={props.onIssued} />
          ) : (
            <p className="muted">Peça a um administrador ou membro da organização.</p>
          )}
        </section>
      );
    case 'agent_installed':
    case 'agent_online':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">
            {data.current === 'agent_installed'
              ? 'Agora: instalar o agente'
              : 'Agora: colocar o agente online'}
          </h2>
          <ul className="plain-list">
            {data.agents.map((a) => (
              <li key={a.id}>
                <strong>{a.name}</strong> ·{' '}
                <span className={`agent-status agent-status-${a.status}`}>
                  {AGENT_STATUS_LABELS[a.status]}
                </span>{' '}
                <span className="muted">
                  · último sinal{' '}
                  {a.lastHeartbeatAt ? (
                    <time dateTime={a.lastHeartbeatAt}>{timeAgo(a.lastHeartbeatAt)}</time>
                  ) : (
                    'nunca'
                  )}
                </span>{' '}
                {manage && a.status === 'pending_install' && !props.issued && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy !== null}
                    onClick={() => void newCommand(a)}
                  >
                    {busy === a.id ? 'Gerando…' : 'Gerar comando de instalação'}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="muted">
            {data.current === 'agent_installed'
              ? props.issued
                ? 'Rode o comando acima no servidor. Esta tela avança sozinha quando o agente se conectar.'
                : 'Cada comando vale uma vez. Ao gerar outro, o anterior deste servidor deixa de valer.'
              : 'O agente foi instalado, mas não manda sinal agora. Confira se o serviço está rodando e se o servidor alcança a plataforma por HTTPS.'}
          </p>
          {failed && <Notice kind="error">{failed}</Notice>}
          <p>
            <a href={servers}>Ver todos os servidores →</a>
          </p>
        </section>
      );
    case 'instance_added':
      return manage ? (
        <InstanceForm
          agents={data.agents}
          base={base}
          title="Agora: cadastrar o banco"
          onCreated={props.onChange}
        />
      ) : (
        <section className="panel panel-accent">
          <h2>Agora: cadastrar o banco</h2>
          <p className="muted">Peça a um administrador ou membro da organização.</p>
        </section>
      );
    case 'first_collection':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">Agora: ligar o agente ao banco</h2>
          <p className="muted">
            Falta o agente ganhar acesso de leitura ao banco. Siga os passos de cada banco abaixo,
            no servidor do agente. Esta tela avança sozinha quando os primeiros dados chegarem.
          </p>
          {data.instances
            .filter((s) => s.agentStatus !== 'revoked' && !s.firstCollectionAt)
            .map((s) => (
              <GrantSteps
                key={s.instance.id}
                instance={s.instance}
                os={data.agents.find((a) => a.id === s.instance.agentId)?.os ?? 'linux'}
                agentVersion={props.agents.find((a) => a.id === s.instance.agentId)?.agentVersion}
              />
            ))}
        </section>
      );
    default:
      return null;
  }
}

/** Status ao vivo de cada banco (E08-04): agente, conexão, permissões e última coleta. */
function LiveStatus({ data, base }: { data: OnboardingResponse; base: string }) {
  return (
    <section className="panel panel-flush" aria-labelledby="status-titulo">
      <h2 id="status-titulo" className="panel-pad">
        Situação ao vivo
      </h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Banco</th>
              <th scope="col">Agente</th>
              <th scope="col">Conexão</th>
              <th scope="col">Permissões</th>
              <th scope="col">Última coleta</th>
            </tr>
          </thead>
          <tbody>
            {data.instances.map((s) => (
              <LiveRow key={s.instance.id} s={s} base={base} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function LiveRow({ s, base }: { s: InstanceLiveStatus; base: string }) {
  return (
    <tr>
      <td>
        <a href={`${base}/servidores/bancos/${s.instance.id}`}>
          <strong>{s.instance.name}</strong>
        </a>
        <br />
        <span className="muted">{supportedEngine(s.instance.engine).label}</span>
      </td>
      <td data-label="Agente">
        {s.agentName}
        <br />
        <span className={`agent-status agent-status-${s.agentStatus}`}>
          {AGENT_STATUS_LABELS[s.agentStatus]}
        </span>
      </td>
      <td data-label="Conexão">
        <span
          className={`dot ${s.connection.state === 'failed' ? 'dot-fail' : s.connection.state === 'ok' ? 'dot-ok' : ''}`}
          aria-hidden="true"
        />{' '}
        {connectionText(s)}
      </td>
      <td data-label="Permissões">
        {s.permissionErrors.length === 0 && s.partialCoverage.length === 0 ? (
          <span className="muted">
            {s.connection.state === 'ok' ? 'Sem erro de permissão' : '—'}
          </span>
        ) : (
          <ul className="plain-list">
            {s.permissionErrors.map((p) => (
              <li key={p.collector}>
                <strong className="text-danger">Falta permissão</strong> em {p.collector}:{' '}
                {p.message}. Rode de novo o script da versão.
              </li>
            ))}
            {s.partialCoverage.map((p) => (
              <li key={p.collector}>
                <strong>Coleta incompleta</strong> ({p.code}) em {p.collector}: {p.message}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td data-label="Última coleta">
        {s.lastCollectionAt ? (
          <time dateTime={s.lastCollectionAt}>{timeAgo(s.lastCollectionAt)}</time>
        ) : (
          <span className="muted">nenhuma ainda</span>
        )}
      </td>
    </tr>
  );
}
