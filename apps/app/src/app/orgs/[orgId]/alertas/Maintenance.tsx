'use client';

import type {
  AgentSummary,
  DatabaseInstance,
  ListMaintenanceWindowsResponse,
  MaintenanceSchedule,
  MaintenanceWindow,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { Field, Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { scheduleText, untilText, WEEKDAY_NAMES, zoneLabel, zoneOptions } from '@/lib/maintenance';

const STATE: Record<MaintenanceWindow['state'], string> = {
  active: 'Em andamento',
  scheduled: 'Agendada',
  ended: 'Terminada',
};

/** Janelas de manutenção (E10-28): o problema aparece, o alerta espera. */
export function Maintenance({ base, manage }: { base: string; manage: boolean }) {
  const url = `${base}/maintenance-windows`;
  const confirm = useConfirm();
  const [items, setItems] = useState<MaintenanceWindow[] | null>(null);
  /** `new` ou a janela em edição. */
  const [editing, setEditing] = useState<MaintenanceWindow | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await api.get<ListMaintenanceWindowsResponse>(url)).items);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [url]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setEditing(null);
      setNotice(done);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="manutencao">
      <div className="overview-head">
        <h2 id="manutencao">Janelas de manutenção</h2>
        {manage && !editing && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setEditing('new')}
          >
            Nova janela
          </button>
        )}
      </div>
      <p className="muted">
        Durante a janela os problemas aparecem nas telas, mas ninguém recebe alerta. Se o problema
        continuar quando ela acabar, o alerta sai.
      </p>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      {manage && editing && (
        <WindowForm
          key={editing === 'new' ? 'new' : editing.id}
          base={base}
          current={editing === 'new' ? null : editing}
          busy={busy}
          onCancel={() => setEditing(null)}
          onSave={(body) =>
            void act(
              () =>
                editing === 'new' ? api.post(url, body) : api.patch(`${url}/${editing.id}`, body),
              'Janela salva.',
            )
          }
        />
      )}

      {items?.length === 0 && !editing && <p className="muted">Nenhuma janela cadastrada.</p>}
      {items && items.length > 0 && (
        <ul className="alert-list" aria-label="Janelas de manutenção">
          {items.map((w) => (
            <li key={w.id} className="panel">
              <div className="alert-who">
                <strong>{w.name}</strong>
                <span className="muted">
                  {w.target.type === 'server' ? 'Servidor' : 'Banco'}: {w.target.name}
                </span>
                <span>{scheduleText(w.schedule)}</span>
                <span className="alert-state">
                  {STATE[w.state]}
                  {w.activeUntil && ` até ${untilText(w.activeUntil)}`}
                </span>
                {w.createdBy && <span className="muted">Criada por {w.createdBy}</span>}
              </div>
              {manage && (
                <div className="alert-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => setEditing(w)}
                    aria-label={`Alterar ${w.name}`}
                  >
                    Alterar
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    aria-label={`Remover ${w.name}`}
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Remover a janela "${w.name}"?`,
                        effect: {
                          active:
                            'A manutenção acaba agora. Os alertas dos problemas ainda abertos saem em seguida.',
                          scheduled: 'Os alertas passam a sair normalmente nesse horário.',
                          ended: 'A janela sai da lista. Ela já terminou e não muda nenhum alerta.',
                        }[w.state],
                        undo:
                          w.state === 'active'
                            ? 'Em parte. Você pode criar outra janela, mas os alertas que saírem não voltam.'
                            : 'Sim. Basta criar a janela de novo.',
                        affected:
                          w.state === 'ended'
                            ? 'Ninguém.'
                            : `Quem recebe alertas ${w.target.type === 'server' ? 'do servidor' : 'do banco'} ${w.target.name}.`,
                        action: 'Remover janela',
                      });
                      if (ok) {
                        void act(() => api.delete(`${url}/${w.id}`), 'Janela removida.');
                      }
                    }}
                  >
                    Remover
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface Targets {
  servers: Pick<AgentSummary, 'id' | 'name'>[];
  banks: Pick<DatabaseInstance, 'id' | 'name'>[];
}

function WindowForm(props: {
  base: string;
  current: MaintenanceWindow | null;
  busy: boolean;
  onSave: (body: unknown) => void;
  onCancel: () => void;
}) {
  const { base, current } = props;
  const schedule = current?.schedule;
  const once = schedule?.kind === 'once' ? schedule : null;
  const weekly = schedule?.kind === 'weekly' ? schedule : null;
  const [kind, setKind] = useState<MaintenanceSchedule['kind']>(schedule?.kind ?? 'once');
  const [targets, setTargets] = useState<Targets | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [here] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

  useEffect(() => {
    Promise.all([
      api.get<{ items: AgentSummary[] }>(`${base}/agents`),
      api.get<{ items: DatabaseInstance[] }>(`${base}/instances`),
    ]).then(
      ([a, i]) =>
        setTargets({ servers: a.items.filter((x) => x.status !== 'revoked'), banks: i.items }),
      (err: unknown) => setError(errorMessage(err)),
    );
  }, [base]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (name: string) => String(f.get(name) ?? '');
    const weekdays = f.getAll('weekdays').map(Number);
    if (kind === 'weekly' && weekdays.length === 0) {
      setError('Escolha pelo menos um dia da semana.');
      return;
    }
    if (kind === 'once' && text('end') <= text('start')) {
      setError('O fim precisa ser depois do início.');
      return;
    }
    if (kind === 'weekly' && text('startTime') === text('endTime')) {
      setError('O fim precisa ser diferente do início.');
      return;
    }
    setError(null);
    const [type, id] = text('target').split(':');
    const timezone = text('timezone');
    props.onSave({
      name: text('name'),
      target: { type, id },
      schedule:
        kind === 'once'
          ? { kind, timezone, start: text('start'), end: text('end') }
          : { kind, timezone, weekdays, startTime: text('startTime'), endTime: text('endTime') },
    });
  }

  if (!targets) {
    return error ? <Notice kind="error">{error}</Notice> : <p className="loading">Carregando…</p>;
  }
  return (
    <section className="panel panel-accent" aria-labelledby="form-janela">
      <h3 id="form-janela">{current ? 'Alterar janela' : 'Nova janela'}</h3>
      <form onSubmit={submit}>
        <Field
          label="Motivo"
          name="name"
          required
          maxLength={80}
          defaultValue={current?.name}
          placeholder="Ex.: Atualização mensal"
        />
        <div className="field">
          <label htmlFor="target">Onde</label>
          <select
            id="target"
            name="target"
            required
            defaultValue={current ? `${current.target.type}:${current.target.id}` : ''}
          >
            <option value="" disabled>
              Escolha
            </option>
            <optgroup label="Servidor inteiro (e todos os bancos dele)">
              {targets.servers.map((s) => (
                <option key={s.id} value={`server:${s.id}`}>
                  {s.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="Só um banco">
              {targets.banks.map((b) => (
                <option key={b.id} value={`instance:${b.id}`}>
                  {b.name}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
        <div className="field">
          <label htmlFor="kind">Quando</label>
          <select
            id="kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as MaintenanceSchedule['kind'])}
          >
            <option value="once">Uma vez</option>
            <option value="weekly">Toda semana</option>
          </select>
        </div>
        {kind === 'once' ? (
          <div className="form-pair">
            <Field
              label="Início"
              name="start"
              type="datetime-local"
              required
              defaultValue={once?.start}
            />
            <Field label="Fim" name="end" type="datetime-local" required defaultValue={once?.end} />
          </div>
        ) : (
          <>
            <fieldset className="weekdays">
              <legend>Dias em que começa</legend>
              {WEEKDAY_NAMES.map((d, i) => (
                <label key={d} className="check-line">
                  <input
                    type="checkbox"
                    name="weekdays"
                    value={i}
                    defaultChecked={weekly?.weekdays.includes(i)}
                  />
                  {d}
                </label>
              ))}
            </fieldset>
            <div className="form-pair">
              <Field
                label="Das"
                name="startTime"
                type="time"
                required
                defaultValue={weekly?.startTime}
              />
              <Field
                label="Às"
                name="endTime"
                type="time"
                required
                defaultValue={weekly?.endTime}
                hint="Se for menor que o início, termina no dia seguinte."
              />
            </div>
          </>
        )}
        <div className="field">
          <label htmlFor="timezone">Fuso horário</label>
          <select id="timezone" name="timezone" defaultValue={schedule?.timezone ?? here}>
            {zoneOptions(here, schedule?.timezone).map((z) => (
              <option key={z} value={z}>
                {zoneLabel(z)}
              </option>
            ))}
          </select>
        </div>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="row">
          <button type="submit" disabled={props.busy}>
            Salvar
          </button>
          <button type="button" className="secondary" onClick={props.onCancel}>
            Cancelar
          </button>
        </div>
      </form>
    </section>
  );
}
