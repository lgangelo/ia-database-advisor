/**
 * Canal Microsoft Teams com PostgreSQL real (RLS FORCE): endereço cifrado, nunca devolvido nem
 * auditado, troca, teste, falha e isolamento. Roda na VM (pnpm test:integration).
 */
import { AppError, createLogger, newId, systemClock } from '@advisor/core';
import { runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import {
  DEFAULT_PILOT_POLICY,
  EntitlementService,
  StaticPolicySource,
} from '@advisor/entitlements';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlertDestinationsService } from './destinations.service';
import { AlertDispatcher } from './dispatcher';
import { webhookCipher } from './webhook-cipher';

const hasPostgres = Boolean(process.env.ADVISOR_APP_PASSWORD);
const { migrator, app } = hasPostgres
  ? testPools()
  : ({} as Pick<ReturnType<typeof testPools>, 'migrator' | 'app'>);
const plans = hasPostgres ? watchPlans(app) : ({ pool: app } as ReturnType<typeof watchPlans>);
const [orgA, orgB, ana, bia] = [newId(), newId(), newId(), newId()];
const actorA = { orgId: orgA, userId: ana };
const actorB = { orgId: orgB, userId: bia };
const hook = (sig: string) =>
  `https://prod-12.brazilsouth.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=${sig}`;
const cipher = webhookCipher(Buffer.alloc(32, 9).toString('base64'));

const sent: { url: string; card: string }[] = [];
let failure: AppError | null = null;
const dispatcher = new AlertDispatcher({
  pool: plans.pool,
  logger: createLogger({ name: 'teste', level: 'silent' }),
  appUrl: 'https://app.exemplo.test',
  teams: {
    cipher,
    sender: {
      send: async (url, card) => {
        if (failure) throw failure;
        sent.push({ url, card: JSON.stringify(card) });
      },
    },
  },
});
const deps = {
  pool: plans.pool,
  clock: systemClock,
  entitlements: new EntitlementService(new StaticPolicySource(DEFAULT_PILOT_POLICY)),
  emailAvailable: false,
};
const service = new AlertDestinationsService({ ...deps, webhookCipher: cipher });
const teams = (sig: string, name = 'Plantão') => ({
  channel: 'teams' as const,
  name,
  webhookUrl: hook(sig),
  minSeverity: 'HIGH' as const,
  notifyResolved: true,
});
const inOrgA = <T extends object>(sql: string, params: unknown[] = []) =>
  withTenant(
    app,
    { orgId: orgA },
    async ({ client }) => (await client.query(sql, params)).rows as T[],
  );

describe.skipIf(!hasPostgres)('Microsoft Teams com PostgreSQL real', () => {
  let id = '';
  beforeAll(async () => {
    await resetSchema(migrator);
    await runMigrations(migrator);
    for (const [org, user, email] of [
      [orgA, ana, 'ana@exemplo.test'],
      [orgB, bia, 'bia@exemplo.test'],
    ] as const) {
      await app.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified_at)
         VALUES ($1, $2, 'Pessoa', 'x', now())`,
        [user, email],
      );
      await withTenant(app, { orgId: org, userId: user }, async ({ client }) => {
        await client.query(
          'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
          [org, 'Org', `org-${org}`, user],
        );
        await client.query(
          `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
          [newId(), org, user],
        );
      });
    }
  });
  afterAll(async () => {
    await app.end();
    await migrator.end();
  });

  it('cadastra uma vez por organização; o endereço não volta e no banco está cifrado', async () => {
    const created = await service.create(actorA, teams('segredo-a'));
    id = created.destination.id;
    expect(created).toMatchObject({
      link: null,
      destination: { channel: 'teams', name: 'Plantão', target: null, state: 'active' },
    });
    await expect(service.create(actorA, teams('segredo-a', 'Outro'))).rejects.toMatchObject({
      code: 'ALERT_DESTINATION_EXISTS',
    });
    // A mesma equipe pode receber de duas organizações.
    await service.create(actorB, teams('segredo-a'));

    const list = await service.list(actorA);
    expect(list.channels).toEqual({ email: false, telegram: false, teams: true });
    expect(JSON.stringify([created, list])).not.toMatch(/segredo|logic\.azure/);
    const [row] = await inOrgA<{ webhook_ciphertext: Buffer }>('SELECT * FROM alert_destinations');
    expect(JSON.stringify(row)).not.toContain('segredo');
    expect(row!.webhook_ciphertext.toString('latin1')).not.toContain('segredo');
  });

  it('teste chega ao endereço certo; troca de endereço vale no próximo envio', async () => {
    await service.test(actorA, id);
    await dispatcher.runOnce();
    expect(sent.map((s) => s.url)).toEqual([hook('segredo-a')]);
    expect(sent[0]!.card).toContain('os alertas estão chegando aqui');

    failure = new AppError('forbidden', 'teams_webhook_rejected', 'x');
    await service.test(actorA, id);
    await dispatcher.runOnce();
    expect((await service.list(actorA)).items[0]).toMatchObject({
      state: 'failing',
      lastError: 'teams_webhook_rejected',
    });
    failure = null;
    const updated = await service.update(actorA, id, { webhookUrl: hook('segredo-novo') });
    expect(updated).toMatchObject({ state: 'active', lastError: null, target: null });
    await service.test(actorA, id);
    await dispatcher.runOnce();
    expect(sent.at(-1)!.url).toBe(hook('segredo-novo'));

    const other = await service.create(actorA, teams('segredo-b', 'Outro'));
    await expect(
      service.update(actorA, other.destination.id, { webhookUrl: hook('segredo-novo') }),
    ).rejects.toMatchObject({ code: 'ALERT_DESTINATION_EXISTS' });
    await service.remove(actorA, other.destination.id);
  });

  it('problema de verdade vira cartão', async () => {
    const [agent, bank, finding] = [newId(), newId(), newId()];
    await inOrgA(
      `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
       VALUES ($1, $2, 'srv01', 'linux', $3, now())`,
      [agent, orgA, ana],
    );
    await inOrgA(
      `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment,
         collection_interval_seconds, created_by)
       VALUES ($1, $2, $3, 'ERP', 'postgresql', 'production', 60, $4)`,
      [bank, orgA, agent, ana],
    );
    await inOrgA(
      `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
         rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
         recommendation, params, first_seen_at, last_seen_at, occurrences)
       VALUES ($1, $2, $3, 'DB-001', 1, 24, 'k', 's', 'CRITICAL', 'disponibilidade', 'NEW', 't',
         'texto tecnico', 'r', '{}', now(), now(), 1)`,
      [finding, orgA, bank],
    );
    await inOrgA(
      `INSERT INTO alert_events (id, organization_id, finding_id, kind, severity, created_at)
       VALUES ($1, $2, $3, 'opened', 'CRITICAL', now() - interval '1 minute')`,
      [newId(), orgA, finding],
    );
    await dispatcher.runOnce();
    expect(sent.at(-1)!.card).toContain('O banco está fora do ar');
    expect(sent.at(-1)!.card).not.toContain('texto tecnico');
  });

  it('a auditoria diz que o endereço mudou, sem o endereço', async () => {
    const rows = await inOrgA<{ action: string; metadata: Record<string, unknown> }>(
      'SELECT action, metadata FROM audit_logs ORDER BY id',
    );
    expect(rows.map((r) => r.action)).toContain('alert_destination.created');
    expect(rows.find((r) => r.action === 'alert_destination.updated')!.metadata).toEqual({
      webhookChanged: true,
    });
    expect(JSON.stringify(rows)).not.toMatch(/segredo|logic\.azure/);
  });

  it('outra organização não vê, não troca e não testa; linha copiada não decifra', async () => {
    for (const op of [
      () => service.update(actorB, id, { webhookUrl: hook('x') }),
      () => service.test(actorB, id),
      () => service.remove(actorB, id),
    ]) {
      await expect(op()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    // Quem escreve no banco copia o texto cifrado de A para o destino de B.
    const [row] = await inOrgA<{ webhook_ciphertext: Buffer }>(
      'SELECT webhook_ciphertext FROM alert_destinations WHERE id = $1',
      [id],
    );
    await withTenant(app, { orgId: orgB }, ({ client }) =>
      client.query('UPDATE alert_destinations SET webhook_ciphertext = $1', [
        row!.webhook_ciphertext,
      ]),
    );
    const before = sent.length;
    await service.test(actorB, (await service.list(actorB)).items[0]!.id);
    await dispatcher.runOnce();
    expect(sent).toHaveLength(before);
    expect((await service.list(actorB)).items[0]!.lastError).toBe('alert_webhook_unreadable');
  });

  it('sem a chave no servidor, o canal não é oferecido', async () => {
    const off = new AlertDestinationsService(deps);
    expect((await off.list(actorA)).channels.teams).toBe(false);
    await expect(off.create(actorA, teams('z'))).rejects.toMatchObject({
      code: 'ALERT_CHANNEL_UNAVAILABLE',
    });
    await expect(off.update(actorA, id, { webhookUrl: hook('z') })).rejects.toMatchObject({
      code: 'ALERT_CHANNEL_UNAVAILABLE',
    });
  });

  it('toda consulta tem índice que a atenda (T-133)', async () => {
    expect(await plans.unindexed()).toEqual([]);
  });
});
