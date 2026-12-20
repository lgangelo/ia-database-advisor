'use client';

import type { Member, Page } from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { api } from '@/lib/api';
import { ROLE_LABELS, canManageMembers } from '@/lib/roles';

/**
 * Visão geral da organização. Servidores e diagnósticos ainda não existem: aparecem como
 * "em desenvolvimento", nunca com números inventados.
 */
export function Overview() {
  const { org } = useWorkspace();
  const [members, setMembers] = useState<number | null>(null);

  useEffect(() => {
    if (!org) return;
    api
      .get<Page<Member>>(`/orgs/${encodeURIComponent(org.id)}/members?limit=100`)
      .then((res) => setMembers(res.items.length))
      .catch(() => setMembers(null));
  }, [org]);

  if (!org) return null;
  const base = `/orgs/${encodeURIComponent(org.id)}`;
  const manage = canManageMembers(org.role);
  const teamInvited = members !== null && members > 1;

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
          <span className="stat-label">Servidores monitorados</span>
          <span className="stat-value is-empty">—</span>
          <span className="stat-note">Instalação do agente em desenvolvimento.</span>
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
          <li className={teamInvited ? 'is-done' : undefined}>
            <span className="check" aria-hidden="true">
              {teamInvited ? '✓' : '2'}
            </span>
            <span>
              <strong>Convidar a equipe</strong>
              <span className="muted">
                DBAs, desenvolvedores e gestores, cada um com o papel certo.
              </span>
            </span>
            {manage && !teamInvited && (
              <a className="button-link" href={`${base}/membros#convidar`}>
                Convidar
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
                Um comando para Linux ou Windows, com usuário somente leitura no banco.
              </span>
            </span>
            <span className="soon">em desenvolvimento</span>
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
