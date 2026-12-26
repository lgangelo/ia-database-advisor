'use client';

import type { DatabaseInstance } from '@advisor/contracts';
import { useState } from 'react';
import { type AgentChoice, GrantSteps, InstanceForm } from '@/components/instances/InstanceSetup';
import type { ServerBank } from '@/lib/situation';

/**
 * Bancos do servidor, com o cadastro ali mesmo: quem acabou de instalar o agente chega nesta página
 * e não deveria ter de voltar à lista para achar "Adicionar banco".
 */
export function ServerBanks(props: {
  agent: AgentChoice & { agentVersion?: string | null };
  /** `null` = a lista não carregou. */
  banks: readonly ServerBank[] | null;
  base: string;
  manage: boolean;
  onChanged: () => void;
}) {
  const { agent, banks, base } = props;
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<DatabaseInstance | null>(null);
  const canAdd = props.manage && agent.status !== 'revoked';
  if (!canAdd && !banks?.length) return null;
  return (
    <>
      <section className="panel situation" aria-labelledby="bancos">
        <div className="section-head">
          <h2 id="bancos">Bancos neste servidor</h2>
          {canAdd && !adding && (
            <button type="button" onClick={() => setAdding(true)}>
              Adicionar banco
            </button>
          )}
        </div>
        {banks === null ? (
          <p className="muted">Não deu para carregar a lista de bancos deste servidor.</p>
        ) : banks.length === 0 ? (
          <p className="muted">
            Nenhum banco ainda. Pode ser um banco desta máquina ou de outra que ela alcance pela
            rede.
          </p>
        ) : (
          <ul className="plain-list">
            {banks.map((b) => (
              <li key={b.id}>
                <a href={`${base}/servidores/bancos/${encodeURIComponent(b.id)}`}>{b.name}</a>{' '}
                <span className={`tone-${b.state.level}`}>{b.state.label}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {canAdd && adding && (
        <InstanceForm
          agents={[agent]}
          base={base}
          onCreated={(i) => {
            setAdding(false);
            setCreated(i);
            props.onChanged();
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {created && (
        <section className="panel panel-accent" aria-label="Próximo passo">
          <p role="status">
            Banco cadastrado. Agora falta ligar o agente a ele. Estes passos também ficam na{' '}
            <a href={`${base}/servidores/bancos/${encodeURIComponent(created.id)}`}>
              página do banco
            </a>
            .
          </p>
          <GrantSteps instance={created} os={agent.os} agentVersion={agent.agentVersion} />
        </section>
      )}
    </>
  );
}
