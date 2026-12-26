'use client';

import type { AgentSummary, OnboardingResponse } from '@advisor/contracts';
import { GrantSteps } from '@/components/instances/InstanceSetup';
import type { BankLink } from '@/lib/onboarding';

/** Banco que nunca mandou dado: diz o que falta e já mostra o comando, em vez de "confira o agente". */
export function ConnectBank(props: {
  link: BankLink;
  live: OnboardingResponse['instances'][number];
  agent: AgentSummary | undefined;
  manage: boolean;
  base: string;
}) {
  const { link, live, manage, base } = props;
  const server = `${base}/servidores/agentes/${encodeURIComponent(live.instance.agentId)}`;
  return (
    <section className="panel panel-accent" aria-labelledby="ligar-banco">
      <h2 id="ligar-banco">{link.title}</h2>
      <p className="muted">{link.text}</p>
      {link.step === 'connect' ? (
        manage ? (
          <GrantSteps
            instance={live.instance}
            os={props.agent?.os ?? 'linux'}
            agentVersion={props.agent?.agentVersion}
          />
        ) : (
          <p className="muted">Peça a um administrador ou membro da organização.</p>
        )
      ) : (
        <p>
          <a href={link.step === 'install' ? `${base}/servidores` : server}>
            {link.step === 'install' ? 'Gerar o comando de instalação →' : 'Ver o servidor →'}
          </a>
        </p>
      )}
    </section>
  );
}
