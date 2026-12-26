'use client';

import type {
  AlertChannel,
  AlertDestination,
  CreateAlertDestinationResponse,
  FindingSeverity,
  ListAlertDestinationsResponse,
  Member,
  TelegramLink,
} from '@advisor/contracts';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { useConfirm } from '@/components/ConfirmDialog';
import { Field, Notice } from '@/components/ui';
import {
  ALERT_LEVELS,
  ALERT_STATE_LABELS,
  alertAudience,
  alertProblem,
  CHANNEL_LABELS,
  dailyLimitText,
  isTelegramUrl,
  levelValue,
} from '@/lib/alerts';
import { allPages } from '@/lib/all-pages';
import { api, ApiError, errorMessage } from '@/lib/api';
import { canManageMembers } from '@/lib/roles';
import { Maintenance } from './Maintenance';

type Form = AlertChannel | null;

const FORM_TITLE: Record<AlertChannel, string> = {
  telegram: 'Conectar Telegram',
  teams: 'Conectar Microsoft Teams',
  email: 'Alertar por e-mail',
};

/** Nomes dos menus conforme a ajuda da Microsoft (docs/ALERTAS.md). */
function TeamsSteps() {
  return (
    <ol className="steps-list">
      <li>No Teams, abra o menu (…) do canal e escolha Fluxos de trabalho.</li>
      <li>Escolha o modelo que envia alertas de webhook para um canal e salve.</li>
      <li>Copie o endereço que aparece no fim e cole aqui.</li>
    </ol>
  );
}

function WebhookField({ error }: { error: string | undefined }) {
  return (
    <Field
      label="Endereço do canal (webhook)"
      name="webhookUrl"
      error={error}
      type="url"
      required
      maxLength={2048}
      autoComplete="off"
      spellCheck={false}
      placeholder="https://"
      hint="Funciona como uma senha do canal: guardamos cifrado e não mostramos de novo."
    />
  );
}

const CHANNELS = [
  {
    id: 'telegram',
    label: 'Telegram',
    text: 'Mensagem na hora, no celular. Pode ser uma conversa só sua ou um grupo da equipe.',
    action: 'Conectar Telegram',
  },
  {
    id: 'teams',
    label: 'Microsoft Teams',
    text: 'Mensagem num canal da equipe. Quem está no canal lê.',
    action: 'Conectar Teams',
  },
  {
    id: 'email',
    label: 'E-mail',
    text: 'Para pessoas que já são membros desta organização.',
    action: 'Alertar por e-mail',
  },
] as const satisfies readonly { id: AlertChannel; label: string; text: string; action: string }[];

/** Para onde avisar quando um problema abre ou se resolve (E14). */
export function Alerts() {
  const ws = useWorkspace();
  const confirm = useConfirm();
  const base = `/orgs/${encodeURIComponent(ws.org?.id ?? '')}`;
  const manage = ws.org ? canManageMembers(ws.org.role) : false;
  const [data, setData] = useState<ListAlertDestinationsResponse | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [form, setForm] = useState<Form>(null);
  /** Destino do Teams que vai receber outro endereço. */
  const [replacing, setReplacing] = useState<AlertDestination | null>(null);
  const [linking, setLinking] = useState<{ id: string; link: TelegramLink } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | undefined>();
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

  // O formulário abre abaixo dos cartões: sem rolar, no celular parece que nada aconteceu.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (form || replacing) panel.current?.scrollIntoView({ block: 'start' });
  }, [form, replacing]);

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
    setWebhookError(undefined);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError) setWebhookError(err.fieldError('webhookUrl'));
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
        : {
            channel,
            name: f.get('name'),
            ...(channel === 'teams' && { webhookUrl: f.get('webhookUrl') }),
            ...common,
          };
    void act(
      async () => {
        const r = await api.post<CreateAlertDestinationResponse>(`${base}/alerts`, body);
        setForm(null);
        // A lista vem antes: com o estado antigo na tela, o link novo parecia vencido e sumia.
        await load();
        if (r.link) setLinking({ id: r.destination.id, link: r.link });
      },
      {
        email: 'Pronto. Esta pessoa vai receber os alertas por e-mail.',
        teams: 'Canal salvo. Use "Enviar teste" e confira no Teams se a mensagem chegou.',
        telegram: null,
      }[channel],
    );
  }

  function replaceWebhook(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!replacing) return;
    const webhookUrl = new FormData(e.currentTarget).get('webhookUrl');
    void act(async () => {
      await api.patch(`${base}/alerts/${replacing.id}`, { webhookUrl });
      setReplacing(null);
    }, 'Endereço trocado. Use "Enviar teste" para conferir.');
  }

  if (!data) {
    return error ? <Notice kind="error">{error}</Notice> : <p className="loading">Carregando…</p>;
  }

  const { channels, items } = data;
  const anyChannel = channels.telegram || channels.teams || channels.email;
  const openForm = (next: Form) => {
    setReplacing(null);
    setWebhookError(undefined);
    setForm(next);
  };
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
          <h1>Alertas</h1>
          <p className="muted">
            Receba uma mensagem quando um problema aparecer e quando ele se resolver.
          </p>
        </div>
      </div>

      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {!anyChannel && (
        <Notice kind="warning">
          Nenhum canal está ligado ainda, então ninguém recebe mensagem. Enquanto isso, os problemas
          aparecem só em <a href={`${base}/diagnosticos`}>Diagnósticos</a>.
        </Notice>
      )}

      {items.some((d) => d.dailyLimit) && (
        <Notice kind="warning">
          O limite de e-mails de hoje foi atingido. Nenhum alerta se perde: os que faltam chegam num
          resumo amanhã. Até lá, acompanhe em Diagnósticos.
        </Notice>
      )}

      <section aria-labelledby="canais">
        <h2 id="canais">Onde receber</h2>
        <ul className="channel-list">
          {CHANNELS.map((c) => (
            <li key={c.id} className="panel">
              <h3>{c.label}</h3>
              <p className="muted">{c.text}</p>
              {!channels[c.id] ? (
                <p>
                  <strong>Ainda não ligado.</strong>{' '}
                  <span className="muted">Quem cuida da plataforma precisa ligar este canal.</span>
                </p>
              ) : manage ? (
                <button type="button" disabled={busy} onClick={() => openForm(c.id)}>
                  {c.action}
                </button>
              ) : (
                <p className="muted">Quem administra a organização escolhe quem recebe.</p>
              )}
            </li>
          ))}
        </ul>
      </section>

      {manage && form && (
        <section ref={panel} className="panel panel-accent" aria-labelledby="novo-alerta">
          <h2 id="novo-alerta">{FORM_TITLE[form]}</h2>
          {form === 'teams' && <TeamsSteps />}
          <form onSubmit={create} key={form}>
            {form !== 'email' ? (
              <>
                <Field
                  label="Nome para identificar"
                  name="name"
                  required
                  maxLength={80}
                  placeholder="Ex.: Plantão de TI"
                />
                {form === 'teams' && <WebhookField error={webhookError} />}
              </>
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

      {manage && replacing && (
        <section ref={panel} className="panel panel-accent" aria-labelledby="trocar-endereco">
          <h2 id="trocar-endereco">Trocar o endereço de {replacing.name}</h2>
          <TeamsSteps />
          <form onSubmit={replaceWebhook} key={replacing.id}>
            <WebhookField error={webhookError} />
            <div className="row">
              <button type="submit" disabled={busy}>
                Trocar
              </button>
              <button type="button" className="secondary" onClick={() => setReplacing(null)}>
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
        anyChannel &&
        !form && (
          <section className="panel">
            <h2>Ninguém recebe alertas ainda</h2>
            <p className="muted">
              {manage
                ? 'Se um banco parar agora, só quem estiver com esta página aberta vai saber.'
                : 'Peça a quem administra a organização para configurar um destino.'}
            </p>
          </section>
        )
      ) : (
        <ul className="alert-list" aria-label="Destinos de alerta">
          {items.map((d) => {
            const problem = alertProblem(d);
            const limit = dailyLimitText(d);
            // Pausar ou remover apaga o que esperava o resumo: quem clica precisa saber.
            const lost = d.dailyLimit?.waiting
              ? ` ${d.dailyLimit.waiting === 1 ? 'O alerta que espera' : `Os ${d.dailyLimit.waiting} alertas que esperam`} o resumo não ${d.dailyLimit.waiting === 1 ? 'será enviado' : 'serão enviados'}.`
              : '';
            const ready = d.state === 'active' || d.state === 'failing';
            const unlinked = d.state === 'waiting_link' || d.state === 'link_expired';
            return (
              <li key={d.id} className="panel">
                <div className="alert-who">
                  <strong>{d.name}</strong>
                  <span className="muted">
                    {CHANNEL_LABELS[d.channel]}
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
                    {d.channel === 'teams' && channels.teams && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          openForm(null);
                          setReplacing(d);
                        }}
                      >
                        Trocar endereço
                      </button>
                    )}
                    {!unlinked && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={async () => {
                          // Pausar só pede confirmação quando apaga alerta que esperava.
                          if (
                            d.enabled &&
                            lost &&
                            !(await confirm({
                              title: `Pausar os alertas de ${d.name}?`,
                              effect: `Os envios param até você retomar.${lost}`,
                              undo: 'Em parte. Você pode retomar quando quiser, mas o que esperava não volta.',
                              affected: alertAudience(d),
                              action: 'Pausar',
                            }))
                          ) {
                            return;
                          }
                          patch(
                            d,
                            { enabled: !d.enabled },
                            d.enabled ? 'Alertas pausados.' : 'Alertas retomados.',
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
                      onClick={async () => {
                        const ok = await confirm({
                          title: `Remover ${d.name} dos alertas?`,
                          effect: `Os alertas param na hora e o histórico de envios deste destino é apagado.${lost}`,
                          undo:
                            d.channel === 'email'
                              ? 'Em parte. Você pode cadastrar a pessoa de novo, mas o histórico não volta.'
                              : 'Em parte. Você pode conectar de novo, mas o histórico não volta.',
                          affected: alertAudience(d),
                          action: 'Remover',
                        });
                        if (ok) {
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
