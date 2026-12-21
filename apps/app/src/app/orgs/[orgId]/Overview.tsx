'use client';

import type { AgentSummary, Member, Page } from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { api } from '@/lib/api';
import { ROLE_LABELS, canManageMembers } from '@/lib/roles';
import { inviteSkippedKey, inviteStepState } from '@/lib/workspace';

/**
 * Visão geral da organização. Diagnósticos e o instalador do agente ainda não existem: aparecem
 * como "em desenvolvimento", nunca com números inventados.
 */
export function Overview() {
  const { org } = useWorkspace();
  const [members, setMembers] = useState<number | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);

  useEffect(() => {
    if (!org) return;
    setSkipped(localStorage.getItem(inviteSkippedKey(org.id)) === '1');
    api
      .get<Page<Member>>(`/orgs/${encodeURIComponent(org.id)}/members?limit=100`)
      .then((res) => setMembers(res.items.length))
      .catch(() => setMembers(null));
    api
      .get<{ items: AgentSummary[] }>(`/orgs/${encodeURIComponent(org.id)}/agents`)
      .then((res) => setAgents(res.items.filter((a) => a.status !== 'revoked')))
      .catch(() => setAgents(null));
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
          <span className="stat-label">Agentes online</span>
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
          <span className="stat-label">Achados abertos</span>
          <span className="stat-value is-empty">—</span>
          <span className="stat-note">Aparecem depois do primeiro agente.</span>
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
                <button type="button" className="secondary" onClick={inviteLater}>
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
          <li className="is-soon">
            <span className="check" aria-hidden="true">
              3
            </span>
            <span>
              <strong>Instalar o agente</strong>
              <span className="muted">
                O cadastro do servidor e o comando para Linux ou Windows já existem; o instalador
                ainda está em desenvolvimento.
              </span>
            </span>
            <a className="button-link" href={`${base}/servidores`}>
              Cadastrar servidor
            </a>
          </li>
          <li className="is-soon">
            <span className="check" aria-hidden="true">
              4
            </span>
            <span>
              <strong>Ver o primeiro diagnóstico</strong>
              <span className="muted">Achados com evidências e explicação em linguagem clara.</span>
            </span>
            <span className="soon">em desenvolvimento</span>
          </li>
        </ol>
      </section>
    </>
  );
}
