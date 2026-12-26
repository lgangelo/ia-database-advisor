/**
 * Limite diário de e-mails com PostgreSQL real (RLS FORCE): cota por pessoa e por organização,
 * resumo do dia seguinte, corrida entre workers e isolamento. Roda na VM (pnpm test:integration).
 */
import { AppError, createLogger, newId, systemClock } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import {
  DEFAULT_PILOT_POLICY,
  EntitlementService,
  StaticPolicySource,
} from '@advisor/entitlements';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmailMessage } from '../email-sender';
import { AlertDestinationsService } from './destinations.service';
import { AlertDispatcher } from './dispatcher';
import type { EmailDailyLimits } from './email-quota';

const hasPostgres = Boolean(process.env.ADVISOR_APP_PASSWORD);
const { migrator, app } = hasPostgres
  ? testPools()
  : ({} as Pick<ReturnType<typeof testPools>, 'migrator' | 'app'>);
const plans = hasPostgres ? watchPlans(app) : ({ pool: app } as ReturnType<typeof watchPlans>);
const [orgA, orgB, ana, leo, bia] = [newId(), newId(), newId(), newId(), newId()];
const bank: Record<string, string> = { [orgA]: newId(), [orgB]: newId() };
const actorA = { orgId: orgA, userId: ana };
const actorB = { orgId: orgB, userId: bia };

let emails: EmailMessage[] = [];
let failing = false;
const dispatcher = (emailLimits?: EmailDailyLimits) =>
  new AlertDispatcher({
    pool: plans.pool,
    logger: createLogger({ name: 'teste', level: 'silent' }),
    appUrl: 'https://app.exemplo.test',
    email: {
      send: async (m) => {
        if (failing) throw new AppError('unavailable', 'email_send_failed', 'x');
        emails.push(m);
      },
    },
    emailLimits,
  });
const service = new AlertDestinationsService({
  pool: plans.pool,
  clock: systemClock,
  entitlements: new EntitlementService(new StaticPolicySource(DEFAULT_PILOT_POLICY)),
  emailAvailable: true,
});

const query = <T extends object>(orgId: string, sql: string, params: unknown[] = []) =>
  withTenant(app, { orgId }, async ({ client }) => (await client.query(sql, params)).rows as T[]);
const event = (orgId: string, id: string, kind: string) =>
  query(
    orgId,
    `INSERT INTO alert_events (id, organization_id, finding_id, kind, severity, created_at)
     VALUES ($1, $2, $3, $4, 'CRITICAL', now() - interval '1 minute')`,
    [newId(), orgId, id, kind],
  );
async function open(orgId = orgA): Promise<string> {
  const id = newId();
  await query(
    orgId,
    `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
       rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
       recommendation, params, first_seen_at, last_seen_at, occurrences)
     VALUES ($1, $2, $3, 'DB-001', 1, 24, $4, 's', 'CRITICAL', 'disponibilidade', 'NEW', 't', 'x',
       'r', '{}', now() - interval '10 minutes', now(), 1)`,
    [id, orgId, bank[orgId], `DB-001:${id}`],
  );
  await event(orgId, id, 'opened');
  return id;
}
async function resolve(id: string) {
  await query(orgA, `UPDATE findings SET status = 'RESOLVED', resolved_at = now() WHERE id = $1`, [
    id,
  ]);
  await event(orgA, id, 'resolved');
}
/** Vira o dia: o uso passa a ser de ontem e a espera acaba. */
async function nextDay() {
  await query(orgA, 'UPDATE alert_email_usage SET day = day - 1');
  await query(orgA, `UPDATE alert_deliveries SET next_attempt_at = now() WHERE status = 'held'`);
}
const to = (address: string) => emails.filter((m) => m.to === address);

describe.skipIf(!hasPostgres)('limite diário de e-mails com PostgreSQL real', () => {
  beforeAll(async () => {
    await resetSchema(migrator);
    await runMigrations(migrator);
    for (const [id, name] of [
      [ana, 'ana'],
      [leo, 'leo'],
      [bia, 'bia'],
    ]) {
      await app.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified_at)
         VALUES ($1, $2, $3, 'x', now())`,
        [id, `${name}@exemplo.test`, name],
      );
    }
    for (const [org, members] of [
      [orgA, [ana, leo]],
      [orgB, [bia]],
    ] as const) {
      const [owner] = members;
      const agent = newId();
      await withTenant(app, { orgId: org, userId: owner }, async ({ client }) => {
        await client.query(
          'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
          [org, 'Org', `org-${org}`, owner],
        );
        for (const m of members) {
          await client.query(
            `INSERT INTO memberships (id, organization_id, user_id, role)
             VALUES ($1, $2, $3, 'admin')`,
            [newId(), org, m],
          );
        }
        await client.query(
          `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
           VALUES ($1, $2, 'srv01', 'linux', $3, now())`,
          [agent, org, owner],
        );
        await client.query(
          `INSERT INTO database_instances (id, organization_id, agent_id, name, engine,
             environment, collection_interval_seconds, created_by)
           VALUES ($1, $2, $3, 'ERP', 'postgresql', 'production', 60, $4)`,
          [bank[org], org, agent, owner],
        );
      });
    }
  });
  beforeEach(async () => {
    emails = [];
    failing = false;
    for (const org of [orgA, orgB]) {
      for (const t of ['alert_events', 'alert_destinations', 'alert_email_usage']) {
        await query(org, `DELETE FROM ${t}`);
      }
    }
    for (const [actor, userId] of [
      [actorA, ana],
      [actorB, bia],
    ] as const) {
      // Depois do teste do expurgo, a organização A não existe mais.
      if (!(await query(actor.orgId, 'SELECT 1 FROM organizations')).length) continue;
      await service.create(actor, {
        channel: 'email',
        userId,
        minSeverity: 'HIGH',
        notifyResolved: true,
      });
    }
  });
  afterAll(async () => {
    await app.end();
    await migrator.end();
  });

  it('o último do dia avisa, o resto espera e chega num resumo com a situação de agora', async () => {
    const worker = dispatcher({ perRecipient: 2 });
    const first = await open();
    await worker.runOnce();
    await open();
    await worker.runOnce();
    expect(emails.map((m) => m.subject.includes('último e-mail de hoje'))).toEqual([false, true]);

    // Dois críticos e a resolução do primeiro aparecem depois do limite.
    const waiting = [await open(), await open()];
    expect(await worker.runOnce()).toMatchObject({ held: 1, failed: 0 });
    await resolve(first);
    await worker.runOnce();
    await resolve(waiting[1]!);
    await worker.runOnce();
    expect(emails).toHaveLength(2);
    const [shown] = (await service.list(actorA)).items;
    expect(shown).toMatchObject({ state: 'active', dailyLimit: { waiting: 3 } });
    expect(Date.parse(shown!.dailyLimit!.resumesAt)).toBeGreaterThan(Date.now());
    await expect(service.test(actorA, shown!.id)).rejects.toMatchObject({
      code: 'ALERT_DAILY_LIMIT_REACHED',
    });

    await nextDay();
    await open();
    await worker.runOnce();
    expect(emails).toHaveLength(4);
    const summary = emails[2]!;
    expect(summary.subject).toBe('Resumo de alertas: 3 problemas, 1 crítico aberto');
    for (const id of [first, ...waiting]) expect(summary.text).toContain(`/diagnosticos/${id}`);
    expect(summary.text.match(/^Resolvido:/gm)).toHaveLength(2);
    // O problema novo vem depois do resumo, e de novo é o último do dia.
    expect(emails[3]!.subject).toContain('último e-mail de hoje');
    expect(await query(orgA, `SELECT 1 FROM alert_deliveries WHERE status = 'held'`)).toEqual([]);
    // Quem soube da abertura pelo resumo recebe a resolução.
    await resolve(waiting[0]!);
    await nextDay();
    await worker.runOnce();
    expect(emails.at(-1)!.subject).toContain('[Resolvido]');
  });

  it('a cota da organização avisa cada pessoa antes de acabar', async () => {
    await service.create(actorA, {
      channel: 'email',
      userId: leo,
      minSeverity: 'HIGH',
      notifyResolved: true,
    });
    const worker = dispatcher({ perOrganization: 4 });
    for (let i = 0; i < 4; i++) {
      await open();
      await worker.runOnce();
    }
    expect(emails).toHaveLength(4);
    for (const who of ['ana', 'leo']) {
      expect(to(`${who}@exemplo.test`).at(-1)!.subject, who).toContain('último e-mail de hoje');
    }
    // A outra organização tem a própria cota.
    await open(orgB);
    await worker.runOnce();
    expect(to('bia@exemplo.test')).toHaveLength(1);
    expect((await service.list(actorB)).items[0]!.dailyLimit).toBeNull();
  });

  it('dois workers ao mesmo tempo não passam do limite', async () => {
    for (let i = 0; i < 6; i++) {
      await query(
        orgA,
        `INSERT INTO alert_deliveries (id, organization_id, destination_id, message)
         SELECT $1, $2, id, $3 FROM alert_destinations`,
        [
          newId(),
          orgA,
          JSON.stringify({
            organizationName: 'A',
            opened: [
              {
                findingId: newId(),
                severity: 'HIGH',
                title: 't',
                meaning: 'm',
                instanceName: 'ERP',
              },
            ],
            resolved: [],
          }),
        ],
      );
    }
    const limits = { perRecipient: 3 };
    await Promise.all([dispatcher(limits).runOnce(), dispatcher(limits).runOnce()]);
    await dispatcher(limits).runOnce();
    expect(emails).toHaveLength(3);
    expect((await service.list(actorA)).items[0]!.dailyLimit!.waiting).toBe(3);
  });

  it('envio que falha devolve a vaga; teste sem vaga falha na hora em vez de esperar', async () => {
    const worker = dispatcher({ perRecipient: 1 });
    const [destination] = (await service.list(actorA)).items;
    failing = true;
    await open();
    await worker.runOnce();
    expect((await service.list(actorA)).items[0]!.dailyLimit).toBeNull();
    failing = false;
    // O teste entra na fila antes de o limite chegar.
    await service.test(actorA, destination!.id);
    await query(orgA, 'UPDATE alert_deliveries SET next_attempt_at = now()');
    await worker.runOnce();
    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject).toContain('último e-mail de hoje');
    expect((await service.list(actorA)).items[0]).toMatchObject({
      state: 'failing',
      lastError: 'email_daily_limit',
      dailyLimit: { waiting: 0 },
    });
  });

  it('remover e recriar o destino não zera o dia; pausar descarta o que esperava', async () => {
    const worker = dispatcher({ perRecipient: 1 });
    await open();
    await worker.runOnce();
    const [d] = (await service.list(actorA)).items;
    await service.remove(actorA, d!.id);
    const again = await service.create(actorA, {
      channel: 'email',
      userId: ana,
      minSeverity: 'HIGH',
      notifyResolved: true,
    });
    await open();
    await worker.runOnce();
    expect(emails).toHaveLength(1);
    expect((await service.list(actorA)).items[0]!.dailyLimit!.waiting).toBe(1);
    await service.update(actorA, again.destination.id, { enabled: false });
    expect(await query(orgA, `SELECT 1 FROM alert_deliveries WHERE status = 'held'`)).toEqual([]);
  });

  it('uma organização não vê o uso da outra, e o expurgo apaga tudo', async () => {
    await open();
    await dispatcher({ perRecipient: 1 }).runOnce();
    expect(await query(orgA, 'SELECT 1 FROM alert_email_usage')).toHaveLength(1);
    expect(await query(orgB, 'SELECT 1 FROM alert_email_usage')).toEqual([]);
    expect((await app.query('SELECT 1 FROM advisor.alert_email_usage')).rows).toEqual([]);
    await expect(
      query(
        orgB,
        'INSERT INTO alert_email_usage (organization_id, day, user_id) VALUES ($1, now(), $2)',
        [orgA, ana],
      ),
    ).rejects.toThrow(/row-level security/);
    await query(
      orgA,
      `UPDATE organizations SET status = 'closed', closed_at = now() - interval '31 days',
              purge_after = now() - interval '1 day'`,
    );
    expect(await purgeClosedOrganizations(app)).toEqual([orgA]);
  });

  // Fica por último: cobra o plano de tudo o que os testes acima executaram.
  describe('desempenho', () => {
    it('toda consulta tem índice que a atenda (T-133)', async () => {
      expect(plans.seen()).toBeGreaterThan(10);
      expect(await plans.unindexed()).toEqual([]);
    });
  });
});
