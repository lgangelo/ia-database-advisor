'use client';

import type { AgentEnrollmentResponse, AgentOs, AgentSummary } from '@advisor/contracts';
import { type FormEvent, useState } from 'react';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { installHandoff } from '@/lib/handoff';

export interface IssuedCommand {
  agentName: string;
  os: AgentOs;
  enrollment: AgentEnrollmentResponse;
}

/** Gera o comando de uso único; o anterior deste servidor deixa de valer. */
export async function issueCommand(
  base: string,
  agent: Pick<AgentSummary, 'id' | 'name' | 'os'>,
): Promise<IssuedCommand> {
  const enrollment = await api.post<AgentEnrollmentResponse>(
    `${base}/agents/${agent.id}/enrollments`,
  );
  return { agentName: agent.name, os: agent.os, enrollment };
}

/** Cadastro do servidor, com o comando logo em seguida (Servidores e Primeiros passos). */
export function ServerForm(props: { base: string; onIssued: (c: IssuedCommand) => void }) {
  const [os, setOs] = useState<AgentOs>('linux');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  /** Já cadastrado, mas o comando falhou: tentar de novo não cadastra outro igual. */
  const [saved, setSaved] = useState<AgentSummary | null>(null);
  const apiErr = error instanceof ApiError ? error : undefined;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('name') ?? '');
    setBusy(true);
    setError(null);
    try {
      let agent = saved?.name === name.trim() && saved.os === os ? saved : null;
      if (!agent) {
        agent = await api.post<AgentSummary>(`${props.base}/agents`, { name, os });
        setSaved(agent);
      }
      props.onIssued(await issueCommand(props.base, agent));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form onSubmit={(e) => void submit(e)} className="row" noValidate>
        <Field
          label="Nome do servidor"
          name="name"
          required
          placeholder="ex.: SQL Server ERP produção"
          error={apiErr?.fieldError('name')}
        />
        <div className="field">
          <label htmlFor="os">Sistema operacional</label>
          <select id="os" name="os" value={os} onChange={(e) => setOs(e.target.value as AgentOs)}>
            <option value="linux">Linux</option>
            <option value="windows">Windows</option>
          </select>
        </div>
        <div className="field">
          <button type="submit" disabled={busy}>
            {busy ? 'Gerando…' : 'Gerar comando'}
          </button>
        </div>
      </form>
      {os === 'windows' && (
        <Notice kind="warning">
          O agente para Windows ainda não tem versão final. Se houver uma versão de teste, a próxima
          tela avisa. Para um servidor em uso pela empresa, instale o agente em uma máquina Linux
          que alcance o banco pela rede.
        </Notice>
      )}
      {error && !apiErr?.fieldError('name') && <Notice kind="error">{errorMessage(error)}</Notice>}
    </>
  );
}

/** Comando gerado: aparece uma vez; o token não volta a ser mostrado. */
export function InstallCommand({
  issued,
  onClose,
}: {
  issued: IssuedCommand;
  onClose: () => void;
}) {
  const [os, setOs] = useState<AgentOs>(issued.os);
  const [copied, setCopied] = useState<'command' | 'message' | null>(null);
  const { enrollment } = issued;
  const command = enrollment.installCommands[os];
  // Por sistema: uma release pode sair só para Linux ou com o Windows em versão de teste, sem certificado (D-24).
  const installer = enrollment.installer.platforms[os];

  function copy(what: 'command' | 'message') {
    const text =
      what === 'command'
        ? command
        : installHandoff({
            server: issued.agentName,
            os,
            command,
            expiresAt: enrollment.expiresAt,
          });
    navigator.clipboard.writeText(text).then(
      () => setCopied(what),
      () => setCopied(null),
    );
  }

  return (
    <section className="panel panel-accent" aria-labelledby="comando-titulo">
      <h2 id="comando-titulo">Comando de instalação — {issued.agentName}</h2>
      {!installer.available && (
        <Notice kind="warning">
          <strong>
            {os === 'windows' && enrollment.installer.platforms.linux.available
              ? 'Instalador para Windows ainda não publicado.'
              : 'Instalador ainda não disponível.'}
          </strong>{' '}
          {installer.message}
        </Notice>
      )}
      {installer.available && installer.test && (
        <Notice kind="warning">
          <strong>Versão de teste para Windows.</strong> {installer.message}
        </Notice>
      )}
      {/* Comando que ainda não instala nada não aparece: seria copiado e daria erro no servidor. */}
      {installer.available && (
        <p className="muted">
          Rode como administrador no servidor. O comando vale uma única vez, até{' '}
          {new Date(enrollment.expiresAt).toLocaleString('pt-BR')}. Ele não aparece de novo: se
          perder, gere outro (o anterior deixa de valer).
        </p>
      )}
      <div className="row" role="group" aria-label="Sistema operacional do comando">
        {(['linux', 'windows'] as const).map((o) => (
          <button
            key={o}
            type="button"
            className={o === os ? undefined : 'secondary'}
            aria-pressed={o === os}
            onClick={() => {
              setOs(o);
              setCopied(null);
            }}
          >
            {o === 'linux' ? 'Linux (bash)' : 'Windows (PowerShell)'}
          </button>
        ))}
      </div>
      {installer.available && (
        <pre className="command">
          <code>{command}</code>
        </pre>
      )}
      <div className="row">
        {installer.available && (
          <button type="button" onClick={() => copy('command')}>
            {copied === 'command' ? 'Copiado' : 'Copiar comando'}
          </button>
        )}
        {installer.available && (
          <button type="button" className="secondary" onClick={() => copy('message')}>
            {copied === 'message'
              ? 'Mensagem copiada'
              : 'Copiar mensagem para quem cuida do servidor'}
          </button>
        )}
        <button type="button" className="secondary" onClick={onClose}>
          Fechar
        </button>
      </div>
      <p className="muted" role="status">
        {copied === 'message'
          ? 'A mensagem leva o código de instalação. Envie só para quem vai instalar, por um canal da empresa.'
          : ''}
      </p>
    </section>
  );
}
