'use client';

import type {
  AlertDestination,
  CreateAlertDestinationResponse,
  FindingSeverity,
  ListAlertDestinationsResponse,
  Member,
  TelegramLink,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Field, Notice } from '@/components/ui';
import {
  ALERT_LEVELS,
  ALERT_STATE_LABELS,
  alertProblem,
  dailyLimitText,
  isTelegramUrl,
  levelValue,
} from '@/lib/alerts';
import { allPages } from '@/lib/all-pages';
import { api, errorMessage } from '@/lib/api';
import { canManageMembers } from '@/lib/roles';
import { Maintenance } from './Maintenance';

type Form = 'telegram' | 'email' | null;

/** Para onde avisar quando um problema abre ou se resolve (E14). */
export function Alerts() {
  const ws = useWorkspace();
  const base = `/orgs/${encodeURIComponent(ws.org?.id ?? '')}`;
  const manage = ws.org ? canManageMembers(ws.org.role) : false;
  const [data, setData] = useState<ListAlertDestinationsResponse | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [form, setForm] = useState<Form>(null);
  const [linking, setLinking] = useState<{ id: string; link: TelegramLink } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get<ListAlertDestinationsResponse>(`${base}/alerts`));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (form !== 'email') return;
    allPages<Member>(`${base}/members`)
      .then(setMembers)
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [form, base]);

  // Enquanto o link está aberto, acompanha a conexão; o link vale 15 minutos.
  const linkingId = linking?.id;
  useEffect(() => {
    if (!linkingId) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [linkingId, load]);

  const linked = data?.items.find((d) => d.id === linkingId);
  const linkedState = linked?.state;
  useEffect(() => {
    if (!linkedState || linkedState === 'waiting_link') return;
    setLinking(null);
    if (linkedState !== 'link_expired') {
      setNotice('Telegram conectado. Use "Enviar teste" para conferir.');
    }
  }, [linkedState]);

  async function act(fn: () => Promise<unknown>, done: string | null) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const channel = form;
    if (!channel) return;
    const common = {
      minSeverity: f.get('minSeverity') as FindingSeverity,
      notifyResolved: f.get('notifyResolved') === 'on',
    };
    const body =
      channel === 'email'
        ? { channel, userId: f.get('userId'), ...common }
        : { channel, name: f.get('name'), ...common };
    void act(
      async () => {
        const r = await api.post<CreateAlertDestinationResponse>(`${base}/alerts`, body);
        setForm(null);
        // A lista vem antes: com o estado antigo na tela, o link novo parecia vencido e sumia.
        await load();
        if (r.link) setLinking({ id: r.destination.id, link: r.link });
      },
      channel === 'email' ? 'Pronto. Esta pessoa vai receber os avisos por e-mail.' : null,
    );
  }

  if (!data) {
    return error ? <Notice kind="error">{error}</Notice> : <p className="loading">Carregando…</p>;
  }

  const { channels, items } = data;
  const free = members.filter(
    (m) =>
      m.role !== 'billing' &&
      !items.some((d) => d.channel === 'email' && d.target === m.user.email),
  );
  const patch = (d: AlertDestination, body: Partial<AlertDestination>, done: string) =>
    void act(() => api.patch(`${base}/alerts/${d.id}`, body), done);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{ws.org?.name}</p>
          <h1>Avisos</h1>
          <p className="muted">
            Receba uma mensagem quando um problema aparecer e quando ele se resolver.
          </p>
        </div>
        {manage && (channels.telegram || channels.email) && (
          <div className="row">
            {channels.telegram && (
              <button type="button" disabled={busy} onClick={() => setForm('telegram')}>
                Conectar Telegram
              </button>
            )}
            {channels.email && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setForm('email')}
              >
                Avisar por e-mail
              </button>
            )}
          </div>
        )}
      </div>

      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {!channels.telegram && !channels.email && (
        <Notice kind="warning">
          Nenhum canal de aviso está ligado nesta plataforma. Enquanto isso, os problemas aparecem
          só em Diagnósticos.
        </Notice>
      )}

      {items.some((d) => d.dailyLimit) && (
        <Notice kind="warning">
          O limite de e-mails de hoje foi atingido. Nenhum aviso se perde: os que faltam chegam num
          resumo amanhã. Até lá, acompanhe em Diagnósticos.
        </Notice>
      )}

      {manage && form && (
        <section className="panel panel-accent" aria-labelledby="novo-aviso">
          <h2 id="novo-aviso">{form === 'telegram' ? 'Conectar Telegram' : 'Avisar por e-mail'}</h2>
          <form onSubmit={create} key={form}>
            {form === 'telegram' ? (
              <Field
                label="Nome para identificar"
                name="name"
                required
                maxLength={80}
                placeholder="Ex.: Plantão de TI"
              />
            ) : (
              <div className="field">
                <label htmlFor="userId">Pessoa</label>
                <select id="userId" name="userId" required defaultValue="">
                  <option value="" disabled>
                    Escolha
                  </option>
                  {free.map((m) => (
                    <option key={m.user.id} value={m.user.id}>
                      {m.user.name} ({m.user.email})
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="field">
              <label htmlFor="minSeverity">Avisar sobre</label>
              <select id="minSeverity" name="minSeverity" defaultValue="HIGH">
                {ALERT_LEVELS.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            <label className="check-line">
              <input type="checkbox" name="notifyResolved" defaultChecked />
              Avisar também quando o problema se resolver
            </label>
            <div className="row">
              <button type="submit" disabled={busy}>
                {form === 'telegram' ? 'Continuar' : 'Salvar'}
              </button>
              <button type="button" className="secondary" onClick={() => setForm(null)}>
                Cancelar
              </button>
            </div>
          </form>
        </section>
      )}

      {linking && isTelegramUrl(linking.link.privateUrl) && (
        <section className="panel panel-accent" aria-labelledby="ligar-telegram">
          <h2 id="ligar-telegram">Escolha onde receber</h2>
          <p className="muted">
            Abra o Telegram por um dos links e toque em Iniciar. Esta página percebe sozinha. O link
            vale por 15 minutos e serve para uma conversa só.
          </p>
          <div className="row">
            <a
              className="button-link"
              href={linking.link.privateUrl}
              target="_blank"
              rel="noreferrer"
            >
              Receber numa conversa só minha
            </a>
            <a
              className="button-link secondary"
              href={linking.link.groupUrl}
              target="_blank"
              rel="noreferrer"
            >
              Receber num grupo
            </a>
          </div>
          <p className="muted" role="status">
            Aguardando o Telegram…
          </p>
        </section>
      )}

      {items.length === 0 ? (
        (channels.telegram || channels.email) &&
        !form && (
          <section className="panel">
            <h2>Ninguém recebe avisos ainda</h2>
            <p className="muted">
              {manage
                ? 'Se um banco parar agora, só quem estiver com esta página aberta vai saber.'
                : 'Peça a quem administra a organização para configurar um destino.'}
            </p>
          </section>
        )
      ) : (
        <ul className="alert-list" aria-label="Destinos de aviso">
          {items.map((d) => {
            const problem = alertProblem(d);
            const limit = dailyLimitText(d);
            // Pausar ou remover apaga o que esperava o resumo: quem clica precisa saber.
            const lost = d.dailyLimit?.waiting
              ? ` O que espera o resumo (${d.dailyLimit.waiting}) não será enviado.`
              : '';
            const ready = d.state === 'active' || d.state === 'failing';
            const unlinked = d.state === 'waiting_link' || d.state === 'link_expired';
            return (
              <li key={d.id} className="panel">
                <div className="alert-who">
                  <strong>{d.name}</strong>
                  <span className="muted">
                    {d.channel === 'email' ? 'E-mail' : 'Telegram'}
                    {d.target && d.target !== d.name && <>: {d.target}</>}
                  </span>
                  <span className={`alert-state is-${d.state}`}>{ALERT_STATE_LABELS[d.state]}</span>
                  {limit && <span>{limit}</span>}
                  {problem ? (
                    <span className="muted">{problem}</span>
                  ) : (
                    d.lastSentAt && (
                      <span className="muted">
                        Último envio:{' '}
                        {new Date(d.lastSentAt).toLocaleString('pt-BR', {
                          dateStyle: 'short',
                          timeStyle: 'short',
                        })}
                      </span>
                    )
                  )}
                </div>
                <div className="alert-prefs">
                  {manage ? (
                    <select
                      aria-label={`Gravidade mínima para ${d.name}`}
                      value={levelValue(d.minSeverity)}
                      disabled={busy}
                      onChange={(e) =>
                        patch(
                          d,
                          { minSeverity: e.target.value as FindingSeverity },
                          'Preferência salva.',
                        )
                      }
                    >
                      {ALERT_LEVELS.map((l) => (
                        <option key={l.value} value={l.value}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span>
                      {ALERT_LEVELS.find((l) => l.value === levelValue(d.minSeverity))?.label}
                    </span>
                  )}
                  <label className="check-line">
                    <input
                      type="checkbox"
                      checked={d.notifyResolved}
                      disabled={busy || !manage}
                      onChange={(e) =>
                        patch(d, { notifyResolved: e.target.checked }, 'Preferência salva.')
                      }
                    />
                    Avisar quando se resolver
                  </label>
                </div>
                {manage && (
                  <div className="alert-actions">
                    {unlinked && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const link = await api.post<TelegramLink>(
                              `${base}/alerts/${d.id}/link`,
                            );
                            await load();
                            setLinking({ id: d.id, link });
                          }, null)
                        }
                      >
                        Gerar link
                      </button>
                    )}
                    {ready && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy || limit !== null}
                        onClick={() =>
                          void act(
                            () => api.post(`${base}/alerts/${d.id}/test`),
                            'Teste a caminho. Deve chegar em até 1 minuto.',
                          )
                        }
                      >
                        Enviar teste
                      </button>
                    )}
                    {!unlinked && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (d.enabled && lost && !window.confirm(`Pausar ${d.name}?${lost}`)) {
                            return;
                          }
                          patch(
                            d,
                            { enabled: !d.enabled },
                            d.enabled ? 'Avisos pausados.' : 'Avisos retomados.',
                          );
                        }}
                      >
                        {d.enabled ? 'Pausar' : 'Retomar'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`Parar de avisar ${d.name} e remover?${lost}`)) {
                          void act(() => api.delete(`${base}/alerts/${d.id}`), 'Destino removido.');
                        }
                      }}
                    >
                      Remover
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <p className="muted">
        A mensagem leva o nome da organização e do banco, o problema em linguagem comum e um link.
        Consultas, dados e credenciais nunca são enviados.
      </p>

      {ws.org && <Maintenance base={base} manage={manage} />}
    </>
  );
}
