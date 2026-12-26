import type { AgentSummary, DatabaseInstance, InstanceLiveStatus } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Databases } from '@/app/orgs/[orgId]/servidores/Databases';
import { GrantSteps, InstanceForm } from '@/components/instances/InstanceSetup';
import { ServerBanks } from '@/components/instances/ServerBanks';

const inst: DatabaseInstance = {
  id: '0193f6a0-1111-7222-8333-000000000001',
  agentId: '0193f6c2-0000-7000-8000-0000000000a1',
  name: 'ERP',
  engine: 'postgresql',
  environment: 'production',
  collectionIntervalSeconds: null,
  createdAt: '2026-12-21T10:00:00.000Z',
};
const agents = [
  { id: 'a1', name: 'Servidor 1', os: 'linux' as const, status: 'online' as const },
  { id: 'a2', name: 'Servidor revogado', os: 'linux' as const, status: 'revoked' as const },
  { id: 'a3', name: 'Servidor novo', os: 'windows' as const, status: 'pending_install' as const },
];

describe('cadastro de banco', () => {
  it('engine sem valor marcado: exige a escolha (botão desabilitado)', () => {
    const html = renderToStaticMarkup(
      <InstanceForm agents={agents} base="/orgs/o1" onCreated={() => undefined} />,
    );
    expect(html).toMatch(/<option value="" disabled="" selected="">Escolha…<\/option>/);
    expect(html).toMatch(/<button type="submit" disabled="">Cadastrar banco<\/button>/);
  });

  it('só agentes não revogados aparecem; agente não instalado avisado', () => {
    const html = renderToStaticMarkup(
      <InstanceForm agents={agents} base="/orgs/o1" onCreated={() => undefined} />,
    );
    expect(html).toContain('Servidor 1');
    expect(html).not.toContain('Servidor revogado');
    expect(html).toContain('Servidor novo (agente não instalado)');
  });

  it('sem servidor ativo: pede o cadastro do servidor antes', () => {
    const html = renderToStaticMarkup(
      <InstanceForm agents={[agents[1]!]} base="/orgs/o1" onCreated={() => undefined} />,
    );
    expect(html).toContain('Nenhum servidor ativo');
    expect(html).not.toContain('<form');
  });
});

describe('bancos na página do servidor', () => {
  const html = (agent: (typeof agents)[number], manage: boolean) =>
    renderToStaticMarkup(
      <ServerBanks
        agent={agent}
        banks={[]}
        base="/orgs/o1"
        manage={manage}
        onChanged={() => undefined}
      />,
    );

  it('servidor sem banco oferece o cadastro ali mesmo, também no Windows', () => {
    expect(html(agents[0]!, true)).toContain('Adicionar banco');
    expect(html(agents[2]!, true)).toContain('Adicionar banco');
  });

  it('sem permissão ou com o agente revogado, não oferece', () => {
    expect(html(agents[0]!, false)).toBe('');
    expect(html(agents[1]!, true)).toBe('');
  });
});

describe('passos de permissão do banco', () => {
  it('Linux: caminho completo com sudo, db add com o id do banco e reinício do serviço', () => {
    const html = renderToStaticMarkup(<GrantSteps instance={inst} os="linux" />);
    expect(html).toContain(
      'sudo /opt/advisor-agent/bin/advisor-agent db grants -engine postgresql',
    );
    expect(html).toContain(`db add -engine postgresql -instance-ref ${inst.id}`);
    expect(html).toContain('sudo systemctl restart advisor-agent');
  });

  it('PostgreSQL com agente que tem o db setup: um comando, e o manual recolhido', () => {
    const html = renderToStaticMarkup(
      <GrantSteps instance={inst} os="linux" agentVersion="0.1.1" />,
    );
    const [main, manual] = html.split('<details>');
    expect(main).toContain('db setup -engine postgresql -instance-ref');
    expect(main!.match(/>Copiar</g)).toHaveLength(1);
    expect(manual).toContain('Banco em outro servidor');
    expect(manual).toContain('db add -engine postgresql');
    const old = renderToStaticMarkup(
      <GrantSteps instance={inst} os="linux" agentVersion="0.1.0" />,
    );
    expect(old).not.toContain('db setup');
    expect(old).toContain('db add -engine postgresql');
  });

  it('SQL Server e Oracle com agente 0.4.0: um comando, dizendo qual acesso ele pede', () => {
    const render = (engine: 'sqlserver' | 'oracle', os: 'linux' | 'windows') =>
      renderToStaticMarkup(
        <GrantSteps instance={{ ...inst, engine }} os={os} agentVersion="0.4.0" />,
      ).split('<details>');
    expect(render('sqlserver', 'windows')[0]).toContain('sua conta do Windows');
    expect(render('sqlserver', 'windows')[0]).toContain('PowerShell aberto como administrador');
    expect(render('sqlserver', 'linux')[0]).toContain('senha do sa');
    const [main, manual] = render('oracle', 'linux');
    expect(main).toContain('db setup -engine oracle');
    expect(main).toContain('service name e a senha do SYS');
    expect(manual).toContain('db add -engine oracle');
  });

  it('PostgreSQL: os quatro comandos podem ser copiados', () => {
    const html = renderToStaticMarkup(<GrantSteps instance={inst} os="linux" />);
    expect(html.match(/>Copiar</g)).toHaveLength(4);
  });

  it('Windows: executável em Program Files e Restart-Service', () => {
    const html = renderToStaticMarkup(<GrantSteps instance={inst} os="windows" />);
    expect(html).toContain('AdvisorAgent\\advisor-agent.exe');
    expect(html).toContain('Restart-Service AdvisorAgent');
    expect(html).toContain('PowerShell como administrador');
  });
});

describe('bancos monitorados em Servidores', () => {
  const live = (over: Partial<InstanceLiveStatus> = {}): InstanceLiveStatus => ({
    instance: inst,
    agentName: 'Servidor 1',
    agentStatus: 'online',
    firstCollectionAt: null,
    lastCollectionAt: null,
    connection: { state: 'unknown', error: null },
    permissionErrors: [],
    partialCoverage: [],
    collectors: { ok: 0, error: 0, disabled: 0, starting: 0 },
    ...over,
  });
  const agent = {
    id: inst.agentId,
    name: 'Servidor 1',
    os: 'linux',
    status: 'online',
  } as AgentSummary;
  const render = (l: InstanceLiveStatus[], manage = true, agents = [agent]) =>
    renderToStaticMarkup(
      <Databases
        base="/orgs/o1"
        agents={agents}
        live={l}
        manage={manage}
        onChanged={() => undefined}
      />,
    );

  it('quem gerencia: "Adicionar banco", editar, remover e passos para banco sem coleta', () => {
    const html = render([live()]);
    expect(html).toContain('Adicionar banco');
    expect(html).toContain('Editar');
    expect(html).toContain('Remover');
    expect(html).toContain('Ver passos de permissão');
  });

  it('banco com coleta: sem passos; leitor (viewer) não vê ações', () => {
    const html = render(
      [
        live({
          firstCollectionAt: '2026-12-24T10:00:00Z',
          lastCollectionAt: '2026-12-24T10:00:00Z',
        }),
      ],
      false,
    );
    expect(html).not.toContain('Ver passos de permissão');
    expect(html).not.toContain('Adicionar banco');
    expect(html).not.toContain('Remover');
  });

  it('agente revogado: só oferece remover; sem agente ativo, sem "Adicionar banco"', () => {
    const html = render([live({ agentStatus: 'revoked' })], true, [
      { ...agent, status: 'revoked' },
    ]);
    expect(html).toContain('Agente revogado');
    expect(html).toContain('Remover');
    expect(html).not.toContain('>Editar<');
    expect(html).not.toContain('Ver passos de permissão');
    expect(html).not.toContain('Adicionar banco');
  });
});

describe('passos de permissão do Oracle', () => {
  const ora = { ...inst, engine: 'oracle' as const, name: 'ERP Oracle' };
  it('avisos de prévia, RAC e packs; campo do serviço; senha pela entrada padrão', () => {
    const html = renderToStaticMarkup(<GrantSteps instance={ora} os="linux" />);
    expect(html).toContain('Prévia');
    expect(html).toContain('RAC é recusado');
    expect(html).toContain('Diagnostics Pack e Tuning Pack');
    expect(html).toContain('Service name do Oracle');
    expect(html).toContain('db grants -engine oracle -version 19 -out advisor-grants.sql');
    expect(html).toContain(
      '-port 1521 -service &lt;PREENCHA-O-SERVIÇO&gt; -user C##ADVISOR_MONITOR -password-stdin',
    );
    // Sem serviço, o db add não tem botão de copiar (só o script, o SQL*Plus e o reinício têm).
    expect(html.match(/>Copiar</g)).toHaveLength(3);
    expect(html).toContain('Preencha o service name acima para montar o comando.');
    expect(html).toContain('o serviço não é enviado nem guardado pela plataforma');
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain('FREEPDB1');
    expect(html).toContain('GRANT SELECT ON SYS.V_$SESSION TO C##ADVISOR_MONITOR CONTAINER=ALL;');
    expect(html).toContain('como SYSDBA no CDB$ROOT');
    expect(html).not.toContain('A tela ainda não mostra');
  });
});
