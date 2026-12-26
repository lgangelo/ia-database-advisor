'use client';

import {
  type AgentOs,
  type AgentStatus,
  type DatabaseEngine,
  type DatabaseInstance,
  dbSetupCommand,
  grantInstructions,
  supportedEngine,
} from '@advisor/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { databaseHandoff } from '@/lib/handoff';
import { ENGINE_OPTIONS, ENVIRONMENT_LABELS, pickVersion, versionKey } from '@/lib/onboarding';

export interface AgentChoice {
  id: string;
  name: string;
  os: AgentOs;
  status: AgentStatus;
}

/**
 * Cadastro de banco (usado nos Primeiros passos e em Servidores). Só agentes não revogados; a
 * engine não vem marcada: engine errada faz a ingestão recusar as métricas do banco.
 */
export function InstanceForm(props: {
  agents: readonly AgentChoice[];
  base: string;
  onCreated: (instance: DatabaseInstance) => void;
  onCancel?: () => void;
  title?: string;
  /** Agente já escolhido (ex.: "Adicionar banco" na linha do servidor). */
  agentId?: string;
}) {
  const agents = props.agents.filter((a) => a.status !== 'revoked');
  const [engine, setEngine] = useState<DatabaseEngine | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const apiErr = error instanceof ApiError ? error : undefined;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!engine) {
      setError(new Error('Escolha o tipo de banco.'));
      return;
    }
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<DatabaseInstance>(
        `${props.base}/agents/${encodeURIComponent(String(f.get('agentId')))}/instances`,
        {
          name: String(f.get('name') ?? ''),
          engine,
          environment: String(f.get('environment')),
        },
      );
      props.onCreated(created);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-accent" aria-labelledby="banco-form-titulo">
      <h2 id="banco-form-titulo">{props.title ?? 'Adicionar banco'}</h2>
      <p className="muted">
        Só o nome, o tipo e o ambiente. Endereço, usuário e senha ficam no servidor, com o agente:
        nunca vêm para a plataforma.
      </p>
      {agents.length === 0 ? (
        <p className="muted">Nenhum servidor ativo. Cadastre um servidor antes.</p>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="row" noValidate>
          <Field
            label="Nome do banco"
            name="name"
            required
            placeholder="ex.: ERP produção"
            error={apiErr?.fieldError('name')}
          />
          <div className="field">
            <label htmlFor="engine">Tipo de banco</label>
            <select
              id="engine"
              required
              value={engine}
              aria-invalid={error && !engine ? true : undefined}
              onChange={(e) => setEngine(e.target.value as DatabaseEngine | '')}
            >
              <option value="" disabled>
                Escolha…
              </option>
              {ENGINE_OPTIONS.map((o) => (
                <option key={o.engine} value={o.engine} disabled={o.disabled}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="environment">Ambiente</label>
            <select id="environment" name="environment" defaultValue="production">
              {ENVIRONMENT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="agentId">Servidor (agente)</label>
            <select id="agentId" name="agentId" defaultValue={props.agentId ?? agents[0]?.id}>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.status === 'pending_install' ? ' (agente não instalado)' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <button type="submit" disabled={busy || !engine}>
              Cadastrar banco
            </button>
          </div>
          {props.onCancel && (
            <div className="field">
              <button type="button" className="secondary" onClick={props.onCancel}>
                Cancelar
              </button>
            </div>
          )}
        </form>
      )}
      {error && !apiErr?.fieldError('name') && <Notice kind="error">{errorMessage(error)}</Notice>}
    </section>
  );
}

const ENVIRONMENT_OPTIONS = (
  Object.entries(ENVIRONMENT_LABELS) as [DatabaseInstance['environment'], string][]
).map(([value, label]) => ({ value, label }));

const SETUP_TEXT: Record<DatabaseEngine, { where: string; manual: string }> = {
  postgresql: {
    where: 'Se o banco roda no mesmo servidor do agente, rode este comando no terminal dele:',
    manual: 'Banco em outro servidor, em contêiner ou na nuvem',
  },
  sqlserver: {
    where: 'Rode este comando no servidor do agente. O SQL Server pode estar nele ou em outro:',
    manual: 'Fazer passo a passo, com o DBA criando o usuário',
  },
  oracle: {
    where: 'Rode este comando no servidor do agente. O Oracle pode estar nele ou em outro:',
    manual: 'Fazer passo a passo, com o DBA criando o usuário',
  },
};

/**
 * Conexão de um banco no agente. Quando o agente instalado tem o `db setup` (T-122), um comando só,
 * com o caminho manual recolhido; senão, os passos manuais.
 */
export function GrantSteps(props: {
  instance: DatabaseInstance;
  os: AgentOs;
  agentVersion?: string | null;
}) {
  const { instance, os } = props;
  const setup = dbSetupCommand(instance.engine, instance, os, props.agentVersion);
  if (!setup) return <ManualSteps instance={instance} os={os} />;
  return (
    <div className="grant-steps">
      <h3>
        {instance.name} <span className="muted">· {supportedEngine(instance.engine).label}</span>
      </h3>
      <p>{SETUP_TEXT[instance.engine].where}</p>
      {os === 'windows' && <p className="muted">Use o PowerShell aberto como administrador.</p>}
      <CommandBlock
        text={setup}
        message={databaseHandoff({ database: instance.name, command: setup })}
      />
      {instance.engine === 'sqlserver' && (
        <p className="muted">
          {os === 'windows'
            ? 'O acesso é com a sua conta do Windows, que precisa ser administradora do SQL Server. Se não for, acrescente -admin-user sa.'
            : 'O comando pede a senha do sa (ou de outro administrador, com -admin-user).'}{' '}
          Esse acesso só é usado na hora e não é gravado.
        </p>
      )}
      {instance.engine === 'oracle' && (
        <p className="muted">
          O comando pergunta o endereço, o service name e a senha do SYS. Esse acesso só é usado na
          hora e não é gravado.
        </p>
      )}
      <p className="muted">
        Ele mostra o que vai fazer e pede confirmação. Depois cria um usuário só de leitura, testa a
        coleta e reinicia o agente. A senha desse usuário é aleatória e fica só no servidor do
        agente. O banco aparece com dados no painel em 1 a 2 minutos.
      </p>
      <details>
        <summary>{SETUP_TEXT[instance.engine].manual}</summary>
        <ManualSteps instance={instance} os={os} />
      </details>
    </div>
  );
}

/**
 * Permissões e cadastro no agente de um banco (E08-02): GRANTs do script da versão e os
 * comandos para o sistema do servidor do agente (caminho completo do instalador e reinício).
 */
function ManualSteps({ instance, os }: { instance: DatabaseInstance; os: AgentOs }) {
  const engine = supportedEngine(instance.engine);
  const [version, setVersion] = useState(engine.defaultVersion);

  useEffect(() => {
    setVersion(pickVersion(instance.engine, localStorage.getItem(versionKey(instance.id))));
  }, [instance.engine, instance.id]);

  // Oracle: o service name só preenche o comando, no navegador (estado do componente): não vai para
  // a plataforma, para a URL, para o log nem para o localStorage (D-08, T-117).
  const [service, setService] = useState('');
  const g = grantInstructions(instance.engine, version, instance, os, { service });
  const selectId = `versao-${instance.id}`;
  const serviceId = `servico-${instance.id}`;
  const serviceError = service !== '' && g && !g.addReady ? (g.addProblem ?? undefined) : undefined;
  const shell = os === 'windows' ? 'PowerShell como administrador' : 'terminal';
  const oracle = instance.engine === 'oracle';
  return (
    <div className="grant-steps">
      <h3>
        {instance.name} <span className="muted">· {engine.label}</span>
      </h3>
      <div className="field">
        <label htmlFor={selectId}>Versão</label>
        <select
          id={selectId}
          value={version}
          onChange={(e) => {
            setVersion(e.target.value);
            localStorage.setItem(versionKey(instance.id), e.target.value);
          }}
        >
          {engine.versions.map((v) => (
            <option key={v.version} value={v.version}>
              {v.label}
            </option>
          ))}
        </select>
      </div>
      {oracle && (
        <div className="field">
          <label htmlFor={serviceId}>Service name do Oracle</label>
          <input
            id={serviceId}
            value={service}
            placeholder="ex.: ORCLCDB"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={serviceError ? true : undefined}
            aria-describedby={`${serviceId}-ajuda${serviceError ? ` ${serviceId}-erro` : ''}`}
            onChange={(e) => setService(e.target.value)}
          />
          <span id={`${serviceId}-ajuda`} className="muted">
            Só monta o comando abaixo, aqui no navegador: o serviço não é enviado nem guardado pela
            plataforma.
          </span>
          {serviceError && (
            <span id={`${serviceId}-erro`} className="field-error">
              {serviceError}
            </span>
          )}
        </div>
      )}
      {engine.notices.length > 0 && (
        <Notice kind="warning">
          <ul className="plain-list">
            {engine.notices.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </Notice>
      )}
      {!g ? (
        <Notice kind="warning">
          A tela ainda não mostra os passos de {engine.label}. Veja o guia de onboarding (
          <code>advisor-agent db grants -engine {instance.engine}</code>) no servidor do agente.
        </Notice>
      ) : (
        <>
          <p className="muted">
            Permissões que o script concede ao login <code>{g.login}</code> (só leitura de visões de
            desempenho, nenhum dado de tabela):
          </p>
          <pre className="command">
            <code>{g.grants.join('\n')}</code>
          </pre>
          <ol className="command-steps">
            <li>
              No servidor do agente ({shell}), gere o script desta versão:
              <CommandBlock text={g.scriptCommand} />
            </li>
            <li>
              {oracle
                ? 'Rode o script como SYSDBA no CDB$ROOT (ou na instância, se não for CDB); o SQL*Plus pede a senha do SYS e a do usuário novo sem eco:'
                : 'Rode o script como administrador do banco:'}
              <CommandBlock text={g.runCommand} />
            </li>
            <li>
              {oracle
                ? 'Cadastre o banco no agente (testa conexão, permissões e uma coleta real). O terminal pede a senha sem eco e a entrega ao agente pela entrada padrão; ela fica só no servidor. Se faltar permissão, o agente mostra o GRANT exato:'
                : 'Cadastre o banco no agente (testa conexão, permissões e uma coleta real; a senha é pedida sem eco e fica só no servidor):'}
              <CommandBlock text={g.addCommand} copyable={g.addReady} />
              {!g.addReady && g.addProblem && !serviceError && (
                <p className="muted">{g.addProblem}</p>
              )}
            </li>
            <li>
              Reinicie o serviço para o agente começar a coletar este banco:
              <CommandBlock text={g.restartCommand} />
            </li>
          </ol>
          <p className="muted">
            O banco aparece com dados no painel em 1 a 2 minutos depois do reinício.
          </p>
        </>
      )}
    </div>
  );
}

export function CommandBlock({
  text,
  copyable = true,
  stacked = false,
  message,
}: {
  text: string;
  copyable?: boolean;
  /** Botão embaixo: o texto fica com a linha inteira. */
  stacked?: boolean;
  /** Texto pronto para repassar a quem tem acesso ao servidor. */
  message?: string;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (value: string) =>
    navigator.clipboard.writeText(value).then(
      () => setCopied(value),
      () => setCopied(null),
    );
  return (
    <div className={message || stacked ? 'command-block with-message' : 'command-block'}>
      <pre className="command">
        <code>{text}</code>
      </pre>
      {copyable && (
        <button type="button" className="secondary" onClick={() => void copy(text)}>
          {copied === text ? 'Copiado' : 'Copiar'}
        </button>
      )}
      {message && (
        <button type="button" className="secondary" onClick={() => void copy(message)}>
          {copied === message ? 'Mensagem copiada' : 'Copiar mensagem para o DBA'}
        </button>
      )}
    </div>
  );
}
