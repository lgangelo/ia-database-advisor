'use client';

import {
  type DatabaseEngine,
  type DatabaseInstance,
  grantInstructions,
  type InstanceLiveStatus,
  type OnboardingResponse,
  supportedEngine,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Field, Notice } from '@/components/ui';
import { AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import {
  connectionText,
  ENGINE_OPTIONS,
  pickVersion,
  progressOf,
  STEP_TEXT,
  stepState,
  versionKey,
} from '@/lib/onboarding';

const POLL_MS = 10_000;

/**
 * Primeiros passos (E08-01, E08-02, E08-04, E08-05). Tudo vem da API, derivado do estado real:
 * o fluxo retoma sozinho no primeiro passo não cumprido. Pré-cadastro e comando de instalação
 * são os da tela Servidores (E09-18); aqui não há nenhum dado de exemplo.
 */
export function Onboarding() {
  const { org } = useWorkspace();
  const [data, setData] = useState<OnboardingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  const load = useCallback(async () => {
    if (!base) return;
    try {
      setData(await api.get<OnboardingResponse>(`${base}/onboarding`));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [base]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  if (!org) return null;
  const manage = canManageAgents(org.role);
  const progress = data ? progressOf(data) : null;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Primeiros passos</h1>
          <p className="muted">
            Do cadastro do servidor até a primeira coleta. Cada passo é conferido no que já existe:
            nada é marcado à mão, e o fluxo continua de onde parou.
          </p>
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!data ? (
        !error && <p className="loading">Carregando…</p>
      ) : (
        <>
          {data.completed ? (
            <Notice>
              <strong>Onboarding concluído.</strong> Primeira coleta válida{' '}
              <time dateTime={data.completedAt ?? undefined}>{timeAgo(data.completedAt)}</time>.{' '}
              <a href={`${base}/painel`}>Abrir o painel →</a>
            </Notice>
          ) : (
            progress && (
              <p className="muted" aria-live="polite">
                {progress.done} de {progress.total} passos concluídos.
              </p>
            )
          )}

          <section className="panel" aria-labelledby="passos-titulo">
            <h2 id="passos-titulo">Checklist</h2>
            <ol className="checklist">
              {data.steps.map((s, i) => {
                const st = stepState(data, s.key);
                return (
                  <li
                    key={s.key}
                    className={
                      st === 'done' ? 'is-done' : st === 'current' ? 'is-current' : undefined
                    }
                    aria-current={st === 'current' ? 'step' : undefined}
                  >
                    <span className="check" aria-hidden="true">
                      {st === 'done' ? '✓' : i + 1}
                    </span>
                    <span>
                      <strong>{STEP_TEXT[s.key].title}</strong>
                      <span className="muted">
                        {st === 'done' && s.at ? (
                          <>
                            Feito <time dateTime={s.at}>{timeAgo(s.at)}</time>.
                          </>
                        ) : (
                          STEP_TEXT[s.key].hint
                        )}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </section>

          {data.current && (
            <CurrentStep data={data} base={base} manage={manage} onChange={() => void load()} />
          )}

          {data.instances.length > 0 && <LiveStatus data={data} base={base} />}
          <p className="muted">O estado se atualiza sozinho a cada {POLL_MS / 1000} segundos.</p>
        </>
      )}
    </>
  );
}

/** O que fazer agora, no passo onde o fluxo parou (E08-05). */
function CurrentStep(props: {
  data: OnboardingResponse;
  base: string;
  manage: boolean;
  onChange: () => void;
}) {
  const { data, base, manage } = props;
  const servers = `${base}/servidores`;
  switch (data.current) {
    case 'server_registered':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">Agora: cadastrar o servidor</h2>
          <p className="muted">
            O cadastro gera um comando de instalação de uso único para Linux ou Windows.
          </p>
          {manage ? (
            <a className="button-link" href={`${servers}#novo-servidor`}>
              Cadastrar servidor
            </a>
          ) : (
            <p className="muted">Peça a um administrador ou membro da organização.</p>
          )}
        </section>
      );
    case 'agent_installed':
    case 'agent_online':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">
            {data.current === 'agent_installed'
              ? 'Agora: instalar o agente'
              : 'Agora: colocar o agente online'}
          </h2>
          <ul className="plain-list">
            {data.agents.map((a) => (
              <li key={a.id}>
                <strong>{a.name}</strong> ·{' '}
                <span className={`agent-status agent-status-${a.status}`}>
                  {AGENT_STATUS_LABELS[a.status]}
                </span>{' '}
                <span className="muted">
                  · último sinal{' '}
                  {a.lastHeartbeatAt ? (
                    <time dateTime={a.lastHeartbeatAt}>{timeAgo(a.lastHeartbeatAt)}</time>
                  ) : (
                    'nunca'
                  )}
                </span>
              </li>
            ))}
          </ul>
          <p className="muted">
            {data.current === 'agent_installed'
              ? 'Rode o comando de instalação no servidor, como administrador. Perdeu o comando? Gere outro em Servidores (o anterior deixa de valer).'
              : 'O agente foi instalado, mas não manda sinal agora. Confira se o serviço está rodando e se o servidor alcança a plataforma por HTTPS.'}
          </p>
          <a className="button-link" href={servers}>
            Abrir Servidores
          </a>
        </section>
      );
    case 'instance_added':
      return manage ? (
        <InstanceForm data={data} base={base} onCreated={props.onChange} />
      ) : (
        <section className="panel panel-accent">
          <h2>Agora: cadastrar o banco</h2>
          <p className="muted">Peça a um administrador ou membro da organização.</p>
        </section>
      );
    case 'first_collection':
      return (
        <section className="panel panel-accent" aria-labelledby="agora-titulo">
          <h2 id="agora-titulo">Agora: permissões e primeira coleta</h2>
          <p className="muted">
            Para cada banco: crie o usuário de monitoramento com o script da versão e cadastre o
            banco no agente. O passo termina sozinho quando a primeira coleta válida chegar.
          </p>
          {data.instances
            .filter((s) => s.agentStatus !== 'revoked' && !s.firstCollectionAt)
            .map((s) => (
              <GrantSteps key={s.instance.id} instance={s.instance} />
            ))}
        </section>
      );
    default:
      return null;
  }
}

function InstanceForm(props: { data: OnboardingResponse; base: string; onCreated: () => void }) {
  const installed = props.data.agents.filter((a) => a.enrolledAt !== null);
  const [engine, setEngine] = useState<DatabaseEngine>('sqlserver');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const apiErr = error instanceof ApiError ? error : undefined;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api.post(`${props.base}/agents/${String(f.get('agentId'))}/instances`, {
        name: String(f.get('name') ?? ''),
        engine,
        environment: String(f.get('environment')),
      });
      props.onCreated();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-accent" aria-labelledby="banco-titulo">
      <h2 id="banco-titulo">Agora: cadastrar o banco</h2>
      <p className="muted">
        Só o nome, a engine e o ambiente. Endereço, usuário e senha ficam no servidor, com o agente:
        nunca vêm para a plataforma.
      </p>
      <form onSubmit={(e) => void submit(e)} className="row" noValidate>
        <Field
          label="Nome do banco"
          name="name"
          required
          placeholder="ex.: ERP produção"
          error={apiErr?.fieldError('name')}
        />
        <div className="field">
          <label htmlFor="engine">Engine</label>
          <select
            id="engine"
            value={engine}
            onChange={(e) => setEngine(e.target.value as DatabaseEngine)}
          >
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
            <option value="production">Produção</option>
            <option value="staging">Homologação</option>
            <option value="development">Desenvolvimento</option>
            <option value="other">Outro</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="agentId">Servidor (agente)</label>
          <select id="agentId" name="agentId">
            {installed.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <button type="submit" disabled={busy || installed.length === 0}>
            Cadastrar banco
          </button>
        </div>
      </form>
      {error && !apiErr?.fieldError('name') && <Notice kind="error">{errorMessage(error)}</Notice>}
    </section>
  );
}

/** Instruções por engine e versão (E08-02): GRANTs do script da versão e os três comandos. */
function GrantSteps({ instance }: { instance: DatabaseInstance }) {
  const engine = supportedEngine(instance.engine);
  const [version, setVersion] = useState(engine.defaultVersion);

  useEffect(() => {
    setVersion(pickVersion(instance.engine, localStorage.getItem(versionKey(instance.id))));
  }, [instance.engine, instance.id]);

  const g = grantInstructions(instance.engine, version, instance);
  const selectId = `versao-${instance.id}`;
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
      {!g ? (
        <Notice kind="warning">
          O coletor do agente para {engine.label} ainda não existe. Este banco fica cadastrado, mas
          não haverá coleta até ele ser lançado.
        </Notice>
      ) : (
        <>
          <p className="muted">
            Permissões que o script concede ao login <code>advisor_monitor</code> (só leitura de
            visões de desempenho, nenhum dado de tabela):
          </p>
          <pre className="command">
            <code>{g.grants.join('\n')}</code>
          </pre>
          <ol className="command-steps">
            <li>
              No servidor do agente, gere o script desta versão:
              <pre className="command">
                <code>{g.scriptCommand}</code>
              </pre>
            </li>
            <li>
              Rode o script como administrador do banco:
              <pre className="command">
                <code>{g.runCommand}</code>
              </pre>
            </li>
            <li>
              Cadastre o banco no agente (testa conexão, permissões e uma coleta real):
              <pre className="command">
                <code>{g.addCommand}</code>
              </pre>
            </li>
          </ol>
        </>
      )}
    </div>
  );
}

/** Status ao vivo de cada banco (E08-04): agente, conexão, permissões e última coleta. */
function LiveStatus({ data, base }: { data: OnboardingResponse; base: string }) {
  return (
    <section className="panel panel-flush" aria-labelledby="status-titulo">
      <h2 id="status-titulo" className="panel-pad">
        Status ao vivo
      </h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Banco</th>
              <th scope="col">Agente</th>
              <th scope="col">Conexão</th>
              <th scope="col">Permissões</th>
              <th scope="col">Última coleta</th>
            </tr>
          </thead>
          <tbody>
            {data.instances.map((s) => (
              <LiveRow key={s.instance.id} s={s} base={base} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function LiveRow({ s, base }: { s: InstanceLiveStatus; base: string }) {
  return (
    <tr>
      <td>
        <a href={`${base}/servidores/bancos/${s.instance.id}`}>
          <strong>{s.instance.name}</strong>
        </a>
        <br />
        <span className="muted">{supportedEngine(s.instance.engine).label}</span>
      </td>
      <td>
        {s.agentName}
        <br />
        <span className={`agent-status agent-status-${s.agentStatus}`}>
          {AGENT_STATUS_LABELS[s.agentStatus]}
        </span>
      </td>
      <td>
        <span
          className={`dot ${s.connection.state === 'failed' ? 'dot-fail' : s.connection.state === 'ok' ? 'dot-ok' : ''}`}
          aria-hidden="true"
        />{' '}
        {connectionText(s)}
      </td>
      <td>
        {s.permissionErrors.length === 0 && s.partialCoverage.length === 0 ? (
          <span className="muted">
            {s.connection.state === 'ok' ? 'Sem erro de permissão' : '—'}
          </span>
        ) : (
          <ul className="plain-list">
            {s.permissionErrors.map((p) => (
              <li key={p.collector}>
                <strong className="text-danger">Falta permissão</strong> em {p.collector}:{' '}
                {p.message}. Rode de novo o script da versão.
              </li>
            ))}
            {s.partialCoverage.map((p) => (
              <li key={p.collector}>
                <strong>Cobertura parcial</strong> ({p.code}) em {p.collector}: {p.message}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td>
        {s.lastCollectionAt ? (
          <time dateTime={s.lastCollectionAt}>{timeAgo(s.lastCollectionAt)}</time>
        ) : (
          <span className="muted">nenhuma ainda</span>
        )}
      </td>
    </tr>
  );
}
