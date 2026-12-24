'use client';

import {
  type AgentSummary,
  type DatabaseInstance,
  type InstanceLiveStatus,
  supportedEngine,
} from '@advisor/contracts';
import { useState } from 'react';
import { GrantSteps, InstanceForm } from '@/components/instances/InstanceSetup';
import { AGENT_STATUS_LABELS, timeAgo } from '@/lib/agents';
import { ENVIRONMENT_LABELS } from '@/lib/onboarding';

/**
 * Bancos monitorados (gestão na interface): adicionar a qualquer momento, em qualquer agente não
 * revogado, e ver os passos de permissão e o "db add" de cada banco ainda sem coleta.
 */
export function Databases(props: {
  base: string;
  agents: readonly AgentSummary[];
  /** Bancos com o estado de coleta (GET /onboarding); null enquanto carrega. */
  live: readonly InstanceLiveStatus[] | null;
  manage: boolean;
  onChanged: () => void;
}) {
  const { base, agents, live, manage } = props;
  const [adding, setAdding] = useState(false);
  const [openSteps, setOpenSteps] = useState<string | null>(null);
  const active = agents.filter((a) => a.status !== 'revoked');
  const osOf = (i: DatabaseInstance) => agents.find((a) => a.id === i.agentId)?.os ?? 'linux';

  function created(i: DatabaseInstance) {
    setAdding(false);
    setOpenSteps(i.id);
    props.onChanged();
  }

  return (
    <>
      <div className="section-head">
        <h2 id="bancos-titulo">Bancos monitorados</h2>
        {manage && active.length > 0 && (
          <button
            type="button"
            className={adding ? 'secondary' : undefined}
            aria-expanded={adding}
            aria-controls="novo-banco"
            onClick={() => setAdding((v) => !v)}
          >
            {adding ? 'Fechar' : 'Adicionar banco'}
          </button>
        )}
      </div>
      {manage && adding && (
        <div id="novo-banco">
          <InstanceForm
            agents={active}
            base={base}
            onCreated={created}
            onCancel={() => setAdding(false)}
          />
        </div>
      )}
      <section className="panel panel-flush" aria-labelledby="bancos-titulo">
        {live === null ? (
          <p className="loading">Carregando os bancos…</p>
        ) : live.length === 0 ? (
          <p className="muted empty">
            Nenhum banco cadastrado ainda.
            {manage && active.length > 0
              ? ' Use "Adicionar banco" e siga os passos de permissão que aparecem em seguida.'
              : manage
                ? ' Cadastre um servidor antes.'
                : ''}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Banco</th>
                  <th scope="col">Engine</th>
                  <th scope="col">Ambiente</th>
                  <th scope="col">Servidor</th>
                  <th scope="col">Coleta</th>
                </tr>
              </thead>
              <tbody>
                {live.map((s) => {
                  const i = s.instance;
                  const open = openSteps === i.id;
                  return (
                    <DatabaseRow
                      key={i.id}
                      s={s}
                      base={base}
                      open={open}
                      onToggle={() => setOpenSteps(open ? null : i.id)}
                      os={osOf(i)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function DatabaseRow(props: {
  s: InstanceLiveStatus;
  base: string;
  open: boolean;
  onToggle: () => void;
  os: 'linux' | 'windows';
}) {
  const { s, base, open } = props;
  const i = s.instance;
  const pending = !s.firstCollectionAt && s.agentStatus !== 'revoked';
  return (
    <>
      <tr>
        <td>
          <a href={`${base}/servidores/bancos/${i.id}`}>
            <strong>{i.name}</strong>
          </a>
        </td>
        <td>{supportedEngine(i.engine).label}</td>
        <td>{ENVIRONMENT_LABELS[i.environment]}</td>
        <td>
          {s.agentName}
          <br />
          <span className={`agent-status agent-status-${s.agentStatus}`}>
            {AGENT_STATUS_LABELS[s.agentStatus]}
          </span>
        </td>
        <td>
          {s.lastCollectionAt ? (
            <>
              última <time dateTime={s.lastCollectionAt}>{timeAgo(s.lastCollectionAt)}</time>
            </>
          ) : (
            <span className="muted">nenhuma ainda</span>
          )}
          {pending && (
            <>
              <br />
              <button
                type="button"
                className="text-link"
                aria-expanded={open}
                aria-controls={`passos-${i.id}`}
                onClick={props.onToggle}
              >
                {open ? 'Ocultar passos' : 'Ver passos de permissão'}
              </button>
            </>
          )}
        </td>
      </tr>
      {pending && open && (
        <tr id={`passos-${i.id}`}>
          <td colSpan={5}>
            <GrantSteps instance={i} os={props.os} />
          </td>
        </tr>
      )}
    </>
  );
}
