import { Writable } from 'node:stream';
import { AppError, createLogger, FixedClock } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import { SmtpEmailSender } from '../smtp-email-sender';
import { destinationState } from './destinations.service';
import { retryDelaySec } from './dispatcher';
import { type AlertEvent, type AlertMessage, type AlertTarget, planDeliveries } from './plan';
import { durationText, renderAlertEmail, renderTelegram } from './render';
import { TelegramClient, type TelegramIncoming } from './telegram';
import { hashLinkToken, TelegramLinker } from './telegram-linker';

const T0 = new Date('2026-12-25T12:00:00Z');
const event = (over: Partial<AlertEvent> = {}): AlertEvent => ({
  findingId: 'f1',
  kind: 'opened',
  severity: 'HIGH',
  ruleId: 'DB-002',
  subject: 'bloqueio',
  instanceName: 'ERP',
  firstSeenAt: T0,
  resolvedAt: null,
  ...over,
});
const target = (over: Partial<AlertTarget> = {}): AlertTarget => ({
  id: 'd1',
  minSeverity: 'HIGH',
  notifyResolved: true,
  announced: new Set(),
  ...over,
});
const closed = (over: Partial<AlertEvent> = {}) =>
  event({ kind: 'resolved', resolvedAt: new Date(T0.getTime() + 12 * 60_000), ...over });

it('problema do servidor cita o servidor, não o banco que o guarda (T-148)', () => {
  const [d] = planDeliveries(
    'ACME',
    [event({ ruleId: 'DB-014', subject: '/dados', serverName: 'srv <01>' })],
    [target()],
  );
  const ctx = { appUrl: 'https://app.exemplo.test', orgId: 'o1', now: T0 };
  const telegram = renderTelegram(d!.message, ctx);
  expect(telegram).toContain('O disco do servidor está enchendo');
  expect(telegram).toContain('Servidor: srv &lt;01&gt;');
  expect(telegram).not.toContain('ERP');
  const email = renderAlertEmail('a@exemplo.test', d!.message, ctx);
  expect(email.subject).toBe('[Alto] O disco do servidor está enchendo: srv <01>');
  expect(email.text).toContain('Servidor: srv <01>');
});

describe('planDeliveries: quem recebe o quê', () => {
  it('respeita a gravidade mínima de cada destino', () => {
    const out = planDeliveries(
      'ACME',
      [event({ severity: 'MEDIUM' })],
      [target(), target({ id: 'd2', minSeverity: 'MEDIUM' })],
    );
    expect(out.map((d) => d.destinationId)).toEqual(['d2']);
    expect(out[0]!.announced).toEqual(['f1']);
  });

  it('junta problemas simultâneos numa mensagem só, o mais grave primeiro', () => {
    const [d] = planDeliveries(
      'ACME',
      [event(), event({ findingId: 'f2', severity: 'CRITICAL', ruleId: 'DB-001' })],
      [target()],
    );
    expect(d!.message.opened.map((i) => i.findingId)).toEqual(['f2', 'f1']);
  });

  it('resolução só chega a quem recebeu a abertura', () => {
    const known = target({ id: 'sabia', announced: new Set(['f1']) });
    const out = planDeliveries('ACME', [closed()], [target({ id: 'nao-sabia' }), known]);
    expect(out.map((d) => d.destinationId)).toEqual(['sabia']);
    expect(out[0]!.message.resolved[0]!.durationMs).toBe(12 * 60_000);
    expect(planDeliveries('ACME', [closed()], [{ ...known, notifyResolved: false }])).toEqual([]);
  });

  it('abriu e resolveu no mesmo grupo: uma linha só, até para quem desligou os resolvidos', () => {
    const [d] = planDeliveries('ACME', [event(), closed()], [target({ notifyResolved: false })]);
    expect(d!.message.opened).toEqual([]);
    expect(d!.message.resolved).toHaveLength(1);
    // Abaixo da gravidade mínima, nem isso.
    expect(
      planDeliveries('ACME', [event({ severity: 'LOW' }), closed({ severity: 'LOW' })], [target()]),
    ).toEqual([]);
  });

  it('agravamento avisa quem já sabia e quem só agora atinge a gravidade', () => {
    const up = event({ kind: 'escalated', severity: 'CRITICAL' });
    const [first, again] = planDeliveries(
      'ACME',
      [up],
      [
        target({ id: 'novo', minSeverity: 'CRITICAL' }),
        target({ id: 'sabia', announced: new Set(['f1']) }),
      ],
    );
    expect(first!.message.opened[0]!.escalated).toBeUndefined();
    expect(again!.message.opened[0]!.escalated).toBe(true);
  });

  it('regra sem texto comum usa um texto neutro (o técnico pode citar tabela ou consulta)', () => {
    const [d] = planDeliveries(
      'ACME',
      [event({ ruleId: 'DB-999', subject: 'tabela_x' })],
      [target()],
    );
    expect(d!.message.opened[0]!.title).toBe('Novo problema encontrado');
    expect(JSON.stringify(d)).not.toContain('tabela_x');
  });
});

const ctx = { appUrl: 'https://app.exemplo.test', orgId: 'org1' };
const message = (n: number, name = 'ERP'): AlertMessage => ({
  organizationName: 'ACME <b>',
  opened: Array.from({ length: n }, (_, i) => ({
    findingId: `f${i}`,
    severity: 'CRITICAL' as const,
    title: 'O banco está fora do ar',
    meaning: 'O agente não consegue conectar. Os sistemas que dependem dele podem ter parado.',
    instanceName: name,
  })),
  resolved: [],
});

describe('mensagens', () => {
  it('Telegram: escapa nomes, tem link e cabe no limite mesmo com muitos problemas', () => {
    const text = renderTelegram(message(30, '<a href="x">'.padEnd(120, '&')), ctx);
    expect(text).not.toContain('<a href="x">');
    expect(text).toContain('https://app.exemplo.test/orgs/org1/diagnosticos/f0');
    expect(text).toContain('E mais 24');
    // O limite de 4096 do Telegram conta o texto já sem as marcas.
    const visible = text.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, 'x');
    expect(visible.length).toBeLessThan(4096);
  });

  it('e-mail: assunto direto, sem quebra de linha vinda do nome do banco', () => {
    const mail = renderAlertEmail('a@b.test', message(2, 'ERP\r\nBcc: x@y.z'), ctx);
    expect(mail.subject).toBe('[Crítico] O banco está fora do ar: ERP Bcc: x@y.z e mais 1');
    expect(mail.html).toContain('ACME &lt;b&gt;');
    expect(mail.text).toContain('/orgs/org1/alertas');
  });

  it('teste e resolvido', () => {
    const test = { organizationName: 'A', opened: [], resolved: [], test: true };
    expect(renderTelegram(test, ctx)).toContain('os alertas estão chegando aqui');
    expect(renderAlertEmail('a@b.test', test, ctx).subject).toBe('Teste de alerta do Advisor');
    const [d] = planDeliveries('A', [closed()], [target({ announced: new Set(['f1']) })]);
    expect(renderTelegram(d!.message, ctx)).toContain(
      'Resolvido: Consultas travadas (ficou aberto por 12 min)',
    );
  });

  it('duração legível', () => {
    expect([20_000, 60 * 60_000, 95 * 60_000, 50 * 3_600_000].map(durationText)).toEqual([
      'menos de 1 min',
      '1 h',
      '1 h 35 min',
      '2 d 2 h',
    ]);
  });
});

const TOKEN = '123456:segredo-do-bot';
const reply = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('TelegramClient', () => {
  it.each([
    [403, {}, 'telegram_chat_unreachable', 'forbidden'],
    [401, {}, 'telegram_token_invalid', 'unavailable'],
    [429, { retry_after: 7 }, 'telegram_rate_limited', 'rate_limited'],
    [400, { migrate_to_chat_id: -1001 }, 'telegram_chat_migrated', 'conflict'],
    [500, {}, 'telegram_failed', 'unavailable'],
  ])('erro %i vira código estável', async (code, parameters, expected, kind) => {
    const api = new TelegramClient(
      TOKEN,
      reply({ ok: false, error_code: code, parameters, description: 'cru' }, code),
    );
    const err = await api.sendMessage('1', 'x').catch((e: unknown) => e as AppError);
    expect(err).toMatchObject({ code: expected, kind });
  });

  it('falha de rede não revela o token do bot', async () => {
    const api = new TelegramClient(TOKEN, (async (url: string) => {
      throw new Error(`falha em ${url}`);
    }) as unknown as typeof fetch);
    const err = (await api.sendMessage('1', 'x').catch((e: unknown) => e)) as AppError;
    expect(err.code).toBe('telegram_unreachable');
    expect(`${err.message}${err.stack}${JSON.stringify(err)}${String(err.cause)}`).not.toContain(
      TOKEN,
    );
  });

  it('lê conversas e limpa o nome', async () => {
    const api = new TelegramClient(
      TOKEN,
      reply({
        ok: true,
        result: [
          {
            update_id: 5,
            message: { text: '/start x', chat: { id: -9, type: 'group', title: 'TI\n1' } },
          },
          { update_id: 6 },
        ],
      }),
    );
    expect(await api.getUpdates(0, 0)).toEqual([
      { updateId: 5, chatId: '-9', chatType: 'group', chatName: 'TI 1', text: '/start x' },
      { updateId: 6, chatId: '', chatType: '', chatName: '', text: '' },
    ]);
  });
});

const logger = createLogger({
  name: 'teste',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe('TelegramLinker', () => {
  const token = 'A'.repeat(43);
  function setup(result = 'linked', auditDown = false) {
    const queries: unknown[][] = [];
    const sent: string[] = [];
    const audited: unknown[] = [];
    const errors: string[] = [];
    const linker = new TelegramLinker({
      pool: {
        connect: async () => {
          if (auditDown) throw new Error('sem conexão');
          return {
            query: async (sql: string, params: unknown[]) => {
              if (/INSERT INTO audit_logs/.test(sql)) audited.push(params[4]);
              return { rows: [] };
            },
            release: () => undefined,
          };
        },
        query: async (_sql: string, params: unknown[]) => {
          queries.push(params);
          const id = '0193f6c2-0000-7000-8000-00000000000a';
          return {
            rows: [{ result, organization_name: 'ACME', organization_id: id, destination_id: id }],
          };
        },
      } as never,
      telegram: {
        sendMessage: async (_c, html) => void sent.push(html),
        getUpdates: async () => [],
      },
      logger: { ...logger, error: (_o: unknown, m: string) => void errors.push(m) } as never,
    });
    const say = (text: string, chatType = 'private') =>
      linker.handle({
        updateId: 1,
        chatId: '7',
        chatType,
        chatName: 'Ana',
        text,
      } as TelegramIncoming);
    return { queries, sent, say, audited, errors };
  }

  it('conecta pelo código, em conversa e em grupo, e só o hash vai ao banco', async () => {
    const { queries, sent, say, audited } = setup();
    await say(`/start ${token}`);
    await say(`/start@advisor_bot ${token}`, 'supergroup');
    expect(queries).toEqual([
      [hashLinkToken(token), '7', 'Ana'],
      [hashLinkToken(token), '7', 'Ana'],
    ]);
    expect(sent[0]).toContain('Pronto!');
    expect(audited).toEqual(['alert_destination.linked', 'alert_destination.linked']);
  });

  it('auditoria fora do ar: a conexão já feita vale e o erro vai para o log', async () => {
    const { sent, say, errors } = setup('linked', true);
    await say(`/start ${token}`);
    expect(sent[0]).toContain('Pronto!');
    expect(errors).toHaveLength(1);
  });

  it('código vencido explica; mensagem comum em grupo é ignorada', async () => {
    const { queries, sent, say } = setup('invalid');
    await say(`/start ${token}`);
    expect(sent[0]).toContain('venceu');
    await say('bom dia', 'group');
    await say('/start', 'group');
    await say("/start ' OR 1=1", 'group');
    expect(queries).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('lê, avança o offset e para quando pedem', async () => {
    const offsets: number[] = [];
    let released = 0;
    const client = {
      query: async () => ({ rows: [{ ok: true }] }),
      on: () => undefined,
      off: () => undefined,
      release: () => void (released += 1),
    };
    const linker = new TelegramLinker(
      {
        pool: { connect: async () => client, query: async () => ({ rows: [] }) } as never,
        telegram: {
          sendMessage: async () => undefined,
          getUpdates: async (offset, _t, signal) => {
            offsets.push(offset);
            if (offsets.length > 1) {
              await new Promise((_r, reject) => {
                signal!.addEventListener('abort', () => reject(new Error('parado')));
              });
            }
            return [{ updateId: 41, chatId: '1', chatType: 'private', chatName: 'A', text: 'oi' }];
          },
        },
        logger,
      },
      5,
    );
    linker.start();
    while (offsets.length < 2) await new Promise((r) => setTimeout(r, 1));
    await linker.stop();
    expect(offsets).toEqual([0, 42]);
    expect(released).toBe(1);
  });
});

describe('estado e tentativas', () => {
  const now = new FixedClock('2026-12-25T12:00:00Z').now();
  const row = {
    kind: 'telegram' as const,
    telegram_chat_id: null,
    link_expires_at: new Date(now.getTime() + 1000),
    enabled: true,
    last_error: null,
    recipient: null,
  };
  it('deriva a situação do destino', () => {
    expect(destinationState(row, now)).toBe('waiting_link');
    expect(destinationState({ ...row, link_expires_at: now }, now)).toBe('link_expired');
    const on = { ...row, telegram_chat_id: '1' };
    expect(destinationState(on, now)).toBe('active');
    expect(destinationState({ ...on, last_error: 'x' }, now)).toBe('failing');
    expect(destinationState({ ...on, enabled: false }, now)).toBe('paused');
    expect(destinationState({ ...row, kind: 'email' }, now)).toBe('unavailable');
  });

  it('espera crescente, com teto de 1 h, respeitando o pedido do serviço', () => {
    expect([1, 2, 3, 8].map((n) => retryDelaySec(n))).toEqual([60, 120, 240, 3600]);
    expect(retryDelaySec(1, 300)).toBe(300);
  });
});

describe('SmtpEmailSender', () => {
  const base = { host: 'smtp.test', port: 587, secure: false, from: 'Advisor <a@b.test>' };
  const mail = { to: 'ana@exemplo.test', subject: 's', text: 't', html: 'h' };
  it('manda para um endereço só e esconde a resposta do servidor', async () => {
    const calls: unknown[] = [];
    await new SmtpEmailSender({
      ...base,
      transport: { sendMail: async (m: unknown) => void calls.push(m) } as never,
    }).send(mail);
    expect(calls[0]).toMatchObject({ to: { name: '', address: 'ana@exemplo.test' } });

    const failing = (e: object) =>
      new SmtpEmailSender({
        ...base,
        transport: {
          sendMail: async () => {
            throw Object.assign(new Error('535 senha errada de ana@exemplo.test'), e);
          },
        } as never,
      })
        .send(mail)
        .catch((err: unknown) => err as AppError);
    const auth = await failing({ code: 'EAUTH', responseCode: 535 });
    expect(auth).toMatchObject({ kind: 'unavailable', code: 'email_send_failed' });
    expect(JSON.stringify(auth) + String(auth)).not.toContain('ana@');
    expect(await failing({ code: 'EENVELOPE', responseCode: 550 })).toMatchObject({
      kind: 'validation',
    });
  });
});
