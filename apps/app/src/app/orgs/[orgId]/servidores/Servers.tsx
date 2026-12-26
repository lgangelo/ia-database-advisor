'use client';

import type {
  AgentSummary,
  InstanceLiveStatus,
  OnboardingResponse,
  OrganizationWithRole,
} from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { useWorkspace } from '@/components/AppShell';
import {
  InstallCommand,
  type IssuedCommand,
  issueCommand,
  ServerForm,
} from '@/components/agents/InstallCommand';
import { FleetEmpty, FleetTools, Pager } from '@/components/FleetTools';
import { Notice } from '@/components/ui';
import { Databases } from './Databases';
import { AGENT_OS_LABELS, AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useFleetList } from '@/lib/fleet';
import { SERVER_LIST } from '@/lib/fleet-specs';

/** Atualiza a lista sozinha: o status muda quando o agente se conecta. */
const POLL_MS = 15_000;

/**
 * Servidores e agentes (E09-18): pré-cadastro, comando de instalação com token de uso único,
 * status e revogação. Formulário e comando são os mesmos dos Primeiros passos.
 */
export function Servers() {
  const confirm = useConfirm();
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

  function created(command: IssuedCommand) {
    setNotice(null);
    setIssued(command);
    setFormOpen(false);
    void load();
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
          <ServerForm base={base} onIssued={created} />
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
                  <th scope="col">Situação</th>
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
                    <td data-label="Situação">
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
                    <td data-label="Máquina">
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
                    <td data-label="Último sinal">
                      {a.lastHeartbeatAt ? (
                        <time dateTime={a.lastHeartbeatAt}>{timeAgo(a.lastHeartbeatAt)}</time>
                      ) : (
                        <span className="muted">nunca</span>
                      )}
                    </td>
                    {manage && (
                      <td data-label="Ações" className="actions">
                        {a.status !== 'revoked' && (
                          <>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                void act(async () => setIssued(await issueCommand(base, a)), null)
                              }
                            >
                              {a.status === 'pending_install' ? 'Gerar novo comando' : 'Reinstalar'}
                            </button>
                            <button
                              type="button"
                              className="danger"
                              disabled={busy}
                              onClick={async () => {
                                const ok = await confirm({
                                  title: `Revogar o agente "${a.name}"?`,
                                  effect:
                                    'O agente para de enviar dados na hora, e os comandos de instalação dele que não foram usados deixam de valer. O que já foi coletado continua guardado.',
                                  undo: 'Não. Para voltar a acompanhar este servidor, cadastre-o de novo e reinstale o agente.',
                                  affected: `Toda a organização: os bancos deste servidor deixam de ser acompanhados.`,
                                  action: 'Revogar agente',
                                });
                                if (ok) {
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
