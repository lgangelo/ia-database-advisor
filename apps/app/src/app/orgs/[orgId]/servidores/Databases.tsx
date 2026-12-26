'use client';

import {
  AGENT_BINARY,
  type AgentSummary,
  type DatabaseInstance,
  type InstanceLiveStatus,
  supportedEngine,
} from '@advisor/contracts';
import { type FormEvent, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { GrantSteps, InstanceForm } from '@/components/instances/InstanceSetup';
import { FleetEmpty, FleetTools, Pager } from '@/components/FleetTools';
import { Field, Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { AGENT_STATUS_LABELS, timeAgo } from '@/lib/agents';
import { useFleetList } from '@/lib/fleet';
import { collectionIssue, DATABASE_LIST } from '@/lib/fleet-specs';
import { ENGINE_OPTIONS, ENVIRONMENT_LABELS } from '@/lib/onboarding';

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
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [openSteps, setOpenSteps] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  /** Recém-adicionado: fica no topo, com os passos abertos, mesmo com filtro ligado. */
  const [added, setAdded] = useState<string | null>(null);
  const list = useFleetList(live ?? [], DATABASE_LIST, added);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(s: InstanceLiveStatus) {
    const ok = await confirm({
      title: `Remover o banco "${s.instance.name}"?`,
      effect:
        'Ele some das listas, dos painéis e dos diagnósticos, e o agente para de coletá-lo na próxima atualização da configuração. Nada muda dentro do seu banco.',
      undo: 'Não por esta tela. Os dados já coletados não são apagados, mas cadastrar de novo cria outro banco, sem o histórico.',
      affected: 'Toda a organização: ninguém mais vê este banco aqui.',
      action: 'Remover banco',
    });
    if (!ok) return;
    setError(null);
    try {
      await api.delete(`${base}/instances/${encodeURIComponent(s.instance.id)}`);
      setNotice(
        `Banco "${s.instance.name}" removido. No servidor do agente, apague também a credencial local: ${AGENT_BINARY[osOf(s.instance)]} db remove -instance-ref ${s.instance.id}`,
      );
      props.onChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  }
  const active = agents.filter((a) => a.status !== 'revoked');
  const osOf = (i: DatabaseInstance) => agents.find((a) => a.id === i.agentId)?.os ?? 'linux';

  function created(i: DatabaseInstance) {
    setAdding(false);
    setOpenSteps(i.id);
    setAdded(i.id);
    list.goTo(1);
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
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      <FleetTools
        list={list}
        spec={DATABASE_LIST}
        items={live ?? []}
        noun="bancos"
        placeholder="Nome, servidor, tipo ou ambiente"
      />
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
        ) : list.found === 0 ? (
          <FleetEmpty noun="bancos" clear={list.clear} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Banco</th>
                  <th scope="col">Tipo de banco</th>
                  <th scope="col">Ambiente</th>
                  <th scope="col">Servidor</th>
                  <th scope="col">Coleta</th>
                  {manage && <th scope="col">Ações</th>}
                </tr>
              </thead>
              <tbody>
                {list.items.map((s) => {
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
                      agentVersion={agents.find((a) => a.id === i.agentId)?.agentVersion}
                      manage={manage}
                      editing={editing === i.id}
                      onEdit={() => setEditing(editing === i.id ? null : i.id)}
                      onSaved={() => {
                        setEditing(null);
                        setNotice(`Banco "${i.name}" alterado.`);
                        props.onChanged();
                      }}
                      onRemove={() => void remove(s)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Pager {...list} label="Páginas de bancos" />
    </>
  );
}

function DatabaseRow(props: {
  s: InstanceLiveStatus;
  base: string;
  open: boolean;
  onToggle: () => void;
  os: 'linux' | 'windows';
  agentVersion?: string | null;
  manage: boolean;
  editing: boolean;
  onEdit: () => void;
  onSaved: () => void;
  onRemove: () => void;
}) {
  const { s, base, open } = props;
  const i = s.instance;
  const pending = !s.firstCollectionAt && s.agentStatus !== 'revoked';
  const issue = collectionIssue(s);
  const cols = props.manage ? 6 : 5;
  return (
    <>
      <tr>
        <td>
          <a href={`${base}/servidores/bancos/${i.id}`}>
            <strong>{i.name}</strong>
          </a>
        </td>
        <td data-label="Tipo de banco">{supportedEngine(i.engine).label}</td>
        <td data-label="Ambiente">{ENVIRONMENT_LABELS[i.environment]}</td>
        <td data-label="Servidor">
          {s.agentName}
          <br />
          <span className={`agent-status agent-status-${s.agentStatus}`}>
            {AGENT_STATUS_LABELS[s.agentStatus]}
          </span>
        </td>
        <td data-label="Coleta">
          {s.lastCollectionAt ? (
            <>
              última <time dateTime={s.lastCollectionAt}>{timeAgo(s.lastCollectionAt)}</time>
            </>
          ) : (
            <span className="muted">nenhuma ainda</span>
          )}
          {/* As outras pendências já aparecem no servidor ou em "nenhuma ainda". */}
          {(s.connection.state === 'failed' || s.permissionErrors.length > 0) && issue && (
            <>
              <br />
              <span className="tone-attention">{issue}</span>
            </>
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
        {props.manage && (
          <td data-label="Ações" className="actions">
            {s.agentStatus === 'revoked' ? (
              <span className="muted">Agente revogado: este banco não é mais coletado.</span>
            ) : (
              <button
                type="button"
                className="secondary"
                aria-expanded={props.editing}
                onClick={props.onEdit}
              >
                {props.editing ? 'Cancelar' : 'Editar'}
              </button>
            )}
            <button type="button" className="danger" onClick={props.onRemove}>
              Remover
            </button>
          </td>
        )}
      </tr>
      {props.manage && props.editing && (
        <tr>
          <td colSpan={cols}>
            <EditForm s={s} base={base} onSaved={props.onSaved} />
          </td>
        </tr>
      )}
      {pending && open && (
        <tr id={`passos-${i.id}`}>
          <td colSpan={cols}>
            <GrantSteps instance={i} os={props.os} agentVersion={props.agentVersion} />
          </td>
        </tr>
      )}
    </>
  );
}

/** Edição: nome, ambiente e intervalo; engine só antes da primeira coleta válida. */
function EditForm(props: { s: InstanceLiveStatus; base: string; onSaved: () => void }) {
  const i = props.s.instance;
  const engineLocked = props.s.firstCollectionAt !== null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const apiErr = error instanceof ApiError ? error : undefined;
  const id = (n: string) => `${n}-${i.id}`;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const interval = String(f.get('interval') ?? '').trim();
    const body: Record<string, unknown> = {
      name: String(f.get('name') ?? ''),
      environment: String(f.get('environment')),
      collectionIntervalSeconds: interval === '' ? null : Number(interval),
    };
    if (!engineLocked) body.engine = String(f.get('engine'));
    setBusy(true);
    setError(null);
    try {
      await api.patch(`${props.base}/instances/${encodeURIComponent(i.id)}`, body);
      props.onSaved();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="row"
      noValidate
      aria-label={`Editar ${i.name}`}
    >
      <Field
        label="Nome"
        name="name"
        id={id('nome')}
        required
        defaultValue={i.name}
        error={apiErr?.fieldError('name')}
      />
      <div className="field">
        <label htmlFor={id('engine')}>Tipo de banco</label>
        <select id={id('engine')} name="engine" defaultValue={i.engine} disabled={engineLocked}>
          {ENGINE_OPTIONS.map((o) => (
            <option key={o.engine} value={o.engine} disabled={o.disabled && o.engine !== i.engine}>
              {o.label}
            </option>
          ))}
        </select>
        {engineLocked && (
          <span className="muted">
            Já houve coleta: para trocar o tipo de banco, remova e cadastre de novo.
          </span>
        )}
      </div>
      <div className="field">
        <label htmlFor={id('ambiente')}>Ambiente</label>
        <select id={id('ambiente')} name="environment" defaultValue={i.environment}>
          {(Object.keys(ENVIRONMENT_LABELS) as (keyof typeof ENVIRONMENT_LABELS)[]).map((k) => (
            <option key={k} value={k}>
              {ENVIRONMENT_LABELS[k]}
            </option>
          ))}
        </select>
      </div>
      <Field
        label="Intervalo de coleta (s)"
        name="interval"
        id={id('intervalo')}
        type="number"
        min={15}
        max={3600}
        placeholder="padrão da organização"
        defaultValue={i.collectionIntervalSeconds ?? ''}
        hint="15 a 3600; vazio = padrão. O plano pode impor um mínimo."
        error={apiErr?.fieldError('collectionIntervalSeconds')}
      />
      <div className="field">
        <button type="submit" disabled={busy}>
          Salvar
        </button>
      </div>
      {error && !apiErr?.fieldError('name') && !apiErr?.fieldError('collectionIntervalSeconds') && (
        <Notice kind="error">{errorMessage(error)}</Notice>
      )}
    </form>
  );
}
