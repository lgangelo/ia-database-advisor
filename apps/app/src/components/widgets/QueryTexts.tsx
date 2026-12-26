import {
  type AgentSummary,
  QUERY_TEXT_MIN_AGENT_VERSION,
  type QueryTextsResponse,
  queryTextCommand,
} from '@advisor/contracts';
import { useState } from 'react';
import { CommandBlock } from '@/components/instances/InstanceSetup';
import { formatSql } from '@/lib/usage';

/** O comando de uma consulta, recolhido. Só aparece com o envio ligado (D-25). */
export function QueryText({ item }: { item: QueryTextsResponse['items'][number] | undefined }) {
  if (!item) {
    return (
      <p className="muted">O texto ainda não chegou. Ele vem poucos minutos depois da consulta.</p>
    );
  }
  if (item.text === null) {
    return (
      <p className="muted">
        Texto não enviado: não deu para garantir que todos os valores sairiam dele.
      </p>
    );
  }
  return (
    <details>
      <summary>Ver o comando</summary>
      <CommandBlock text={formatSql(item.text)} stacked />
    </details>
  );
}

/**
 * Situação do texto das consultas no banco: ligado, com o aviso dos valores removidos e o botão de
 * desligar; desligado, uma frase e o comando. A plataforma não liga nada: o comando roda no servidor.
 */
export function QueryTextStatus(props: {
  texts: QueryTextsResponse;
  instanceId: string;
  agent: Pick<AgentSummary, 'os' | 'agentVersion'> | undefined;
  /** Dono ou administrador. */
  manage: boolean;
  onDisable: () => Promise<void>;
}) {
  const { texts, agent, manage } = props;
  const [busy, setBusy] = useState(false);
  if (texts.enabled) {
    return (
      <div>
        <p className="muted">
          O texto das consultas está ligado neste banco. Os valores digitados foram removidos no seu
          servidor, antes do envio: no lugar de cada um aparece <code>?</code>.
        </p>
        {manage && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (
                !window.confirm(
                  'Desligar o texto das consultas deste banco? Os textos guardados são apagados agora. Para ligar de novo, é preciso rodar o comando no servidor.',
                )
              )
                return;
              setBusy(true);
              void props.onDisable().finally(() => setBusy(false));
            }}
          >
            {busy ? 'Desligando…' : 'Desligar e apagar os textos'}
          </button>
        )}
      </div>
    );
  }
  const command = agent && queryTextCommand(props.instanceId, agent.os, agent.agentVersion);
  return (
    <div>
      <p className="muted">
        Você pode ver aqui o comando de cada consulta, sem os valores digitados. Vem desligado e só
        liga com um comando no servidor do agente.
        {!manage && ' Peça a um administrador da organização.'}
        {manage &&
          agent &&
          !command &&
          ` Antes, atualize o agente para a versão ${QUERY_TEXT_MIN_AGENT_VERSION} ou mais nova.`}
      </p>
      {manage && command && (
        <details>
          <summary>Como ligar</summary>
          <p className="muted">
            {agent.os === 'windows'
              ? 'No servidor do agente, abra o PowerShell como administrador e rode:'
              : 'No servidor do agente, rode:'}
          </p>
          <CommandBlock text={command} stacked />
          <p className="muted">
            Ele explica o que será enviado e pede confirmação. Os textos chegam em alguns minutos.
          </p>
        </details>
      )}
    </div>
  );
}
