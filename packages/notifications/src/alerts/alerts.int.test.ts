/**
 * Alertas com PostgreSQL real (papel advisor_app, RLS FORCE): evento do achado → entrega → envio,
 * conexão do Telegram e isolamento entre organizações. Roda na VM (pnpm test:integration).
 */
import { AppError, createLogger, newId, systemClock } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import {
  DEFAULT_PILOT_POLICY,
  EntitlementService,
  StaticPolicySource,
} from '@advisor/entitlements';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EmailMessage } from '../email-sender';
import { AlertDestinationsService } from './destinations.service';
import { AlertDispatcher } from './dispatcher';
import type { TelegramApi } from './telegram';
import { TelegramLinker } from './telegram-linker';

// O vm-test também roda este pacote só com Redis, sem as senhas do PostgreSQL: aí ele se pula.
const hasPostgres = Boolean(process.env.ADVISOR_APP_PASSWORD);
const { migrator, app } = hasPostgres
  ? testPools()
  : ({} as Pick<ReturnType<typeof testPools>, 'migrator' | 'app'>);
const plans = hasPostgres ? watchPlans(app) : ({ pool: app } as ReturnType<typeof watchPlans>);
const user = newId();
const outsider = newId();
const orgA = newId();
const orgB = newId();
const instances: Record<string, string> = { [orgA]: newId(), [orgB]: newId() };
const actorA = { orgId: orgA, userId: user };
const actorB = { orgId: orgB, userId: outsider };
const logger = createLogger({ name: 'teste', level: 'silent' });

const telegramSent: { chatId: string; html: string }[] = [];
const emails: EmailMessage[] = [];
let telegramError: AppError | null = null;
const telegram: TelegramApi = {
  sendMessage: async (chatId, html) => {
    if (telegramError) throw telegramError;
    telegramSent.push({ chatId, html });
  },
  getUpdates: async () => [],
};
const dispatcher = new AlertDispatcher({
  pool: plans.pool,
  logger,
  appUrl: 'https://app.exemplo.test',
  telegram,
  email: { send: async (m) => void emails.push(m) },
});
const linker = new TelegramLinker({ pool: plans.pool, telegram, logger });
const service = new AlertDestinationsService({
  pool: plans.pool,
  clock: systemClock,
  entitlements: new EntitlementService(new StaticPolicySource(DEFAULT_PILOT_POLICY)),
  emailAvailable: true,
  telegramBot: 'advisor_bot',
});

async function seedOrg(orgId: string, slug: string, owner: string) {
  await withTenant(app, { orgId, userId: owner }, async ({ client }) => {
    await client.query(
      'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, slug, slug, owner],
    );
    await client.query(
      `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
      [newId(), orgId, owner],
    );
    const agent = newId();
    await client.query(
      `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
       VALUES ($1, $2, 'Servidor', 'linux', $3, now())`,
      [agent, orgId, owner],
    );
    await client.query(
      `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment,
         collection_interval_seconds, created_by)
       VALUES ($1, $2, $3, 'ERP', 'postgresql', 'production', 60, $4)`,
      [instances[orgId], orgId, agent, owner],
    );
  });
}

/** Evento já fora da janela de agrupamento. */
async function addEvent(orgId: string, findingId: string, kind: string, severity = 'CRITICAL') {
  await withTenant(app, { orgId }, async ({ client }) => {
    if (kind === 'opened') {
      await client.query(
        `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
           rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
           recommendation, params, first_seen_at, last_seen_at, occurrences)
         VALUES ($1, $2, $3, 'DB-001', 1, 19, $4, 'db_up', $5, 'disponibilidade', 'NEW', 't',
           'resumo tecnico', 'r', '{}', now() - interval '10 minutes', now(), 1)`,
        [findingId, orgId, instances[orgId], `DB-001:${findingId}`, severity],
      );
    } else {
      await client.query(
        `UPDATE findings SET status = 'RESOLVED', resolved_at = now() WHERE id = $1`,
        [findingId],
      );
    }
    await client.query(
      `INSERT INTO alert_events (id, organization_id, finding_id, kind, severity, created_at)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute')`,
      [newId(), orgId, findingId, kind, severity],
    );
  });
}

const tokenOf = (url: string) => new URL(url).searchParams.get('start')!;
const start = (chatId: string, url: string) =>
  linker.handle({
    updateId: 1,
    chatId,
    chatType: 'private',
    chatName: 'Plantão',
    text: `/start ${tokenOf(url)}`,
  });

describe.skipIf(!hasPostgres)('alertas com PostgreSQL real', () => {
  beforeAll(async () => {
    await resetSchema(migrator);
    await runMigrations(migrator);
    for (const [id, email] of [
      [user, 'ana@exemplo.test'],
      [outsider, 'bia@exemplo.test'],
    ]) {
      await app.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified_at)
       VALUES ($1, $2, 'Pessoa', 'x', now())`,
        [id, email],
      );
    }
    await seedOrg(orgA, 'org-a', user);
    await seedOrg(orgB, 'org-b', outsider);
  });

  afterAll(async () => {
    await app.end();
    await migrator.end();
  });

  const finding = newId();
  let telegramId = '';

  it('conecta o Telegram com código de uso único e cadastra o e-mail de um membro', async () => {
    const created = await service.create(actorA, {
      channel: 'telegram',
      name: 'Plantão',
      minSeverity: 'HIGH',
      notifyResolved: true,
    });
    telegramId = created.destination.id;
    expect(created.destination.state).toBe('waiting_link');
    await start('100', created.link!.privateUrl);
    expect(telegramSent.at(-1)!.html).toContain('Pronto!');
    await start('999', created.link!.privateUrl);
    expect(telegramSent.at(-1)!.html).toContain('venceu');

    const email = { channel: 'email', minSeverity: 'HIGH', notifyResolved: true } as const;
    await service.create(actorA, { ...email, userId: user });
    await expect(service.create(actorA, { ...email, userId: user })).rejects.toMatchObject({
      code: 'ALERT_DESTINATION_EXISTS',
    });
    await expect(service.create(actorA, { ...email, userId: outsider })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const list = await service.list(actorA);
    expect(list.items.map((d) => [d.channel, d.state, d.target])).toEqual([
      ['telegram', 'active', 'Plantão'],
      ['email', 'active', 'ana@exemplo.test'],
    ]);
  });

  it('avisa a abertura uma vez e depois a resolução, só na organização certa', async () => {
    telegramSent.length = 0;
    await addEvent(orgA, finding, 'opened');
    await addEvent(orgB, newId(), 'opened');
    await dispatcher.runOnce();
    await dispatcher.runOnce();
    expect(telegramSent.map((m) => m.chatId)).toEqual(['100']);
    expect(telegramSent[0]!.html).toContain('O banco está fora do ar');
    expect(telegramSent[0]!.html).not.toContain('resumo tecnico');
    expect(emails.map((m) => m.to)).toEqual(['ana@exemplo.test']);

    await addEvent(orgA, finding, 'resolved');
    await dispatcher.runOnce();
    expect(telegramSent).toHaveLength(2);
    expect(telegramSent[1]!.html).toContain('Resolvido');
  });

  it('falha temporária tenta de novo; bot bloqueado para e aparece na tela', async () => {
    telegramSent.length = 0;
    telegramError = new AppError('unavailable', 'telegram_unreachable', 'x');
    await service.test(actorA, telegramId);
    await dispatcher.runOnce();
    const pending = () =>
      withTenant(app, { orgId: orgA }, async ({ client }) => {
        const { rows } = await client.query<{ status: string; attempts: number }>(
          'SELECT status, attempts FROM alert_deliveries ORDER BY created_at DESC, id DESC LIMIT 1',
        );
        return rows[0]!;
      });
    expect(await pending()).toEqual({ status: 'pending', attempts: 1 });
    telegramError = new AppError('forbidden', 'telegram_chat_unreachable', 'x');
    await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query(`UPDATE alert_deliveries SET next_attempt_at = now() WHERE status = 'pending'`),
    );
    await dispatcher.runOnce();
    expect((await pending()).status).toBe('failed');
    const failing = (await service.list(actorA)).items.find((d) => d.id === telegramId)!;
    expect(failing).toMatchObject({ state: 'failing', lastError: 'telegram_chat_unreachable' });
    telegramError = null;
  });

  it('resolvido espera a abertura que ainda não saiu', async () => {
    telegramSent.length = 0;
    const late = newId();
    telegramError = new AppError('unavailable', 'telegram_unreachable', 'x');
    await addEvent(orgA, late, 'opened');
    await dispatcher.runOnce();
    telegramError = null;
    await addEvent(orgA, late, 'resolved');
    await dispatcher.runOnce();
    expect(telegramSent).toEqual([]);
    await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query(`UPDATE alert_deliveries SET next_attempt_at = now() WHERE status = 'pending'`),
    );
    await dispatcher.runOnce();
    expect(telegramSent.map((m) => m.html.includes('Resolvido'))).toEqual([false, true]);
  });

  it('link usado numa conversa já conectada também se gasta', async () => {
    const extra = await service.create(actorA, {
      channel: 'telegram',
      name: 'Repetido',
      minSeverity: 'HIGH',
      notifyResolved: true,
    });
    await start('100', extra.link!.privateUrl);
    expect(telegramSent.at(-1)!.html).toContain('já recebe');
    await start('200', extra.link!.privateUrl);
    expect(telegramSent.at(-1)!.html).toContain('venceu');
    await service.remove(actorA, extra.destination.id);
  });

  it('uma organização não vê nem mexe nos destinos da outra', async () => {
    expect((await service.list(actorB)).items).toEqual([]);
    for (const op of [
      () => service.update(actorB, telegramId, { enabled: false }),
      () => service.remove(actorB, telegramId),
      () => service.renewLink(actorB, telegramId),
      () => service.test(actorB, telegramId),
    ]) {
      await expect(op()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    // Sem organização no contexto, as tabelas parecem vazias para o papel da aplicação.
    for (const t of ['alert_destinations', 'alert_events', 'alert_deliveries']) {
      const { rows } = await app.query(`SELECT 1 FROM advisor.${t}`);
      expect(rows, t).toEqual([]);
    }
  });

  it('quem sai da organização para de receber', async () => {
    emails.length = 0;
    await withTenant(app, { orgId: orgA, userId: user }, ({ client }) =>
      client.query(`UPDATE memberships SET status = 'removed' WHERE user_id = $1`, [user]),
    );
    await addEvent(orgA, newId(), 'opened');
    await dispatcher.runOnce();
    expect(emails).toEqual([]);
    const email = (await service.list(actorA)).items.find((d) => d.channel === 'email')!;
    expect(email).toMatchObject({ state: 'unavailable', target: null });
  });

  it('remover apaga a conversa e os envios; o expurgo apaga o resto', async () => {
    await service.remove(actorA, telegramId);
    const left = await withTenant(app, { orgId: orgA }, async ({ client }) => {
      const { rows } = await client.query(
        'SELECT 1 FROM alert_deliveries WHERE destination_id = $1',
        [telegramId],
      );
      return rows.length;
    });
    expect(left).toBe(0);
    await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query(
        `UPDATE organizations SET status = 'closed', closed_at = now() - interval '31 days',
                purge_after = now() - interval '1 day' WHERE id = $1`,
        [orgA],
      ),
    );
    expect(await purgeClosedOrganizations(app)).toEqual([orgA]);
  });

  // Fica por último: cobra o plano de tudo o que os testes acima executaram.
  describe('desempenho', () => {
    it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
      expect(plans.seen()).toBeGreaterThan(10);
      expect(await plans.unindexed()).toEqual([]);
    });
  });
});
