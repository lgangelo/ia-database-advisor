'use client';

import type {
  AgentEnrollmentResponse,
  AgentOs,
  AgentSummary,
  InstanceLiveStatus,
  OnboardingResponse,
  OrganizationWithRole,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { FleetEmpty, FleetTools, Pager } from '@/components/FleetTools';
import { Field, Notice } from '@/components/ui';
import { Databases } from './Databases';
import { AGENT_OS_LABELS, AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useFleetList } from '@/lib/fleet';
import { SERVER_LIST } from '@/lib/fleet-specs';

/** Atualiza a lista sozinha: o status muda quando o agente se conecta. */
const POLL_MS = 15_000;

interface IssuedCommand {
  agentName: string;
  os: AgentOs;
  enrollment: AgentEnrollmentResponse;
}

/**
 * Servidores e agentes (E09-18): pré-cadastro, comando de instalação com token de uso único,
 * status e revogação. O instalador ainda não existe — a tela diz isso com todas as letras.
 */
export function Servers() {
  const [newOs, setNewOs] = useState<AgentOs>('linux');
  const ws = useWorkspace();
  const orgId = ws.org?.id ?? '';
  const [org, setOrg] = useState<OrganizationWithRole | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [live, setLive] = useState<InstanceLiveStatus[] | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [issued, setIssued] = useState<IssuedCommand | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Falha da atualização automática: some sozinha quando volta. A de uma ação fica. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const list = useFleetList(agents, SERVER_LIST);

  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const load = useCallback(async () => {
    try {
      setOrg(await api.get<OrganizationWithRole>(base));
      setAgents((await api.get<{ items: AgentSummary[] }>(`${base}/agents`)).items);
      setLive((await api.get<OnboardingResponse>(`${base}/onboarding`)).instances);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof ApiError && err.status === 404
          ? 'Organização não encontrada.'
          : errorMessage(err),
      );
    }
  }, [base]);

  // Vindo dos primeiros passos (#novo-servidor): abre o formulário de cadastro já aberto.
  useEffect(() => {
    if (window.location.hash === '#novo-servidor') setFormOpen(true);
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  async function issueCommand(agent: Pick<AgentSummary, 'id' | 'name' | 'os'>) {
    const enrollment = await api.post<AgentEnrollmentResponse>(
      `${base}/agents/${agent.id}/enrollments`,
    );
    setIssued({ agentName: agent.name, os: agent.os, enrollment });
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    setFormError(null);
    setNotice(null);
    setBusy(true);
    try {
      const agent = await api.post<AgentSummary>(`${base}/agents`, {
        name: form.get('name'),
        os: form.get('os'),
      });
      await issueCommand(agent);
      formEl.reset();
      setFormOpen(false);
      await load();
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  async function act(fn: () => Promise<unknown>, done: string | null) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (loadError && !org) return <Notice kind="error">{loadError}</Notice>;
  if (!org) return <p className="loading">Carregando…</p>;
  const manage = canManageAgents(org.role);
  const formApiErr = formError instanceof ApiError ? formError : undefined;
  const active = agents.filter((a) => a.status !== 'revoked');

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.organization.name}</p>
          <h1>Servidores e agentes</h1>
          <p className="muted">
            Um agente por servidor. Ele coleta métricas dos bancos e envia só para a plataforma, por
            conexão de saída (HTTPS).
          </p>
        </div>
        {manage && (
          <button
            type="button"
            className={formOpen ? 'secondary' : undefined}
            aria-expanded={formOpen}
            aria-controls="novo-servidor"
            onClick={() => setFormOpen((v) => !v)}
          >
            {formOpen ? 'Fechar' : 'Cadastrar servidor'}
          </button>
        )}
      </div>
      {notice && <Notice>{notice}</Notice>}
      {loadError && <Notice kind="error">{loadError}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      {manage && formOpen && (
        <section
          className="panel panel-accent"
          id="novo-servidor"
          aria-labelledby="novo-servidor-titulo"
        >
          <h2 id="novo-servidor-titulo">Cadastrar servidor</h2>
          <p className="muted">
            Dê um nome para reconhecer o servidor. Em seguida geramos o comando de instalação.
          </p>
          <form onSubmit={create} className="row" noValidate>
            <Field
              label="Nome do servidor"
              name="name"
              required
              placeholder="ex.: SQL Server ERP produção"
              error={formApiErr?.fieldError('name')}
            />
            <div className="field">
              <label htmlFor="os">Sistema operacional</label>
              <select
                id="os"
                name="os"
                value={newOs}
                onChange={(e) => setNewOs(e.target.value as AgentOs)}
              >
                <option value="linux">Linux</option>
                <option value="windows">Windows</option>
              </select>
            </div>
            <div className="field">
              <button type="submit" disabled={busy}>
                Gerar comando
              </button>
            </div>
          </form>
          {newOs === 'windows' && (
            <Notice kind="warning">
              O agente para Windows ainda não tem versão final. Se houver uma versão de teste, a
              próxima tela avisa. Para um servidor em uso pela empresa, instale o agente em uma
              máquina Linux que alcance o banco pela rede.
            </Notice>
          )}
          {formError && !formApiErr?.fieldError('name') && (
            <Notice kind="error">{errorMessage(formError)}</Notice>
          )}
        </section>
      )}

      {issued && <InstallCommand issued={issued} onClose={() => setIssued(null)} />}

      <FleetTools
        list={list}
        spec={SERVER_LIST}
        items={agents}
        noun="servidores"
        placeholder="Nome, máquina ou versão do agente"
      />
      <section className="panel panel-flush" aria-label="Lista de servidores">
        {agents.length === 0 ? (
          <p className="muted empty">
            Nenhum servidor cadastrado.
            {manage ? ' Use "Cadastrar servidor" para gerar o comando de instalação.' : ''}
          </p>
        ) : list.found === 0 ? (
          <FleetEmpty noun="servidores" clear={list.clear} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Servidor</th>
                  <th scope="col">Status</th>
                  <th scope="col">Máquina</th>
                  <th scope="col">Último sinal</th>
                  {manage && <th scope="col">Ações</th>}
                </tr>
              </thead>
              <tbody>
                {list.items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      {/* Página do servidor (E09-25, T-121): CPU, memória, disco e rede. */}
                      <strong>
                        <a href={`${base}/servidores/agentes/${encodeURIComponent(a.id)}`}>
                          {a.name}
                        </a>
                      </strong>
                      <br />
                      <span className="muted">{AGENT_OS_LABELS[a.os]}</span>
                    </td>
                    <td>
                      <span className={`agent-status agent-status-${a.status}`}>
                        {AGENT_STATUS_LABELS[a.status]}
                      </span>
                      {a.status === 'pending_install' && a.pendingEnrollmentExpiresAt && (
                        <>
                          <br />
                          <span className="muted">
                            comando válido até{' '}
                            {new Date(a.pendingEnrollmentExpiresAt).toLocaleString('pt-BR')}
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {a.hostname ? (
                        <>
                          {a.hostname}
                          <br />
                          <span className="muted">
                            agente {a.agentVersion} · {a.arch}
                          </span>
                        </>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {a.lastHeartbeatAt ? (
                        <time dateTime={a.lastHeartbeatAt}>{timeAgo(a.lastHeartbeatAt)}</time>
                      ) : (
                        <span className="muted">nunca</span>
                      )}
                    </td>
                    {manage && (
                      <td className="actions">
                        {a.status !== 'revoked' && (
                          <>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => void act(() => issueCommand(a), null)}
                            >
                              {a.status === 'pending_install' ? 'Gerar novo comando' : 'Reinstalar'}
                            </button>
                            <button
                              type="button"
                              className="danger"
                              disabled={busy}
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Revogar o agente "${a.name}"? Ele para de enviar dados na hora e não pode ser reativado.`,
                                  )
                                ) {
                                  void act(
                                    () => api.post(`${base}/agents/${a.id}/revoke`),
                                    `Agente "${a.name}" revogado.`,
                                  );
                                }
                              }}
                            >
                              Revogar
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Pager {...list} label="Páginas de servidores" />
      {active.length > 0 && (
        <p className="muted">A lista se atualiza sozinha a cada {POLL_MS / 1000} segundos.</p>
      )}

      <Databases
        base={base}
        agents={agents}
        live={live}
        manage={manage}
        onChanged={() => void load()}
      />
    </>
  );
}

/** Comando gerado: aparece uma vez; o token não volta a ser mostrado. */
function InstallCommand({ issued, onClose }: { issued: IssuedCommand; onClose: () => void }) {
  const [os, setOs] = useState<AgentOs>(issued.os);
  const [copied, setCopied] = useState(false);
  const { enrollment } = issued;
  const command = enrollment.installCommands[os];
  // Por sistema: uma release pode sair só para Linux ou com o Windows em versão de teste, sem certificado (D-24).
  const installer = enrollment.installer.platforms[os];

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="panel panel-accent" aria-labelledby="comando-titulo">
      <h2 id="comando-titulo">Comando de instalação — {issued.agentName}</h2>
      {!installer.available && (
        <Notice kind="warning">
          <strong>
            {os === 'windows' && enrollment.installer.platforms.linux.available
              ? 'Instalador para Windows ainda não publicado.'
              : 'Instalador ainda não disponível.'}
          </strong>{' '}
          {installer.message}
        </Notice>
      )}
      {installer.available && installer.test && (
        <Notice kind="warning">
          <strong>Versão de teste para Windows.</strong> {installer.message}
        </Notice>
      )}
      <p className="muted">
        Rode como administrador no servidor. O comando vale uma única vez, até{' '}
        {new Date(enrollment.expiresAt).toLocaleString('pt-BR')}. Ele não aparece de novo: se
        perder, gere outro (o anterior deixa de valer).
      </p>
      <div className="row" role="group" aria-label="Sistema operacional do comando">
        {(['linux', 'windows'] as const).map((o) => (
          <button
            key={o}
            type="button"
            className={o === os ? undefined : 'secondary'}
            aria-pressed={o === os}
            onClick={() => {
              setOs(o);
              setCopied(false);
            }}
          >
            {o === 'linux' ? 'Linux (bash)' : 'Windows (PowerShell)'}
          </button>
        ))}
      </div>
      <pre className="command">
        <code>{command}</code>
      </pre>
      <div className="row">
        <button type="button" onClick={() => void copy()}>
          {copied ? 'Copiado' : 'Copiar comando'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Fechar
        </button>
      </div>
    </section>
  );
}
