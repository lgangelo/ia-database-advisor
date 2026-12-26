/**
 * Janelas de manutenção com PostgreSQL real (RLS FORCE): horário, espera do alerta, auditoria,
 * isolamento e expurgo. Roda na VM (pnpm test:integration).
 */
import type { SaveMaintenanceWindowRequest } from '@advisor/contracts';
import { createLogger, newId } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AlertDispatcher } from './dispatcher';
import { MaintenanceWindowsService } from './maintenance.service';

const hasPostgres = Boolean(process.env.ADVISOR_APP_PASSWORD);
const { migrator, app } = hasPostgres
  ? testPools()
  : ({} as Pick<ReturnType<typeof testPools>, 'migrator' | 'app'>);
const plans = hasPostgres ? watchPlans(app) : ({ pool: app } as ReturnType<typeof watchPlans>);
const [orgA, orgB, userA, userB] = [newId(), newId(), newId(), newId()];
const agent = { [orgA]: newId(), [orgB]: newId() } as Record<string, string>;
const bank = { [orgA]: newId(), [orgB]: newId() } as Record<string, string>;
const bank2 = newId();
const actorA = { orgId: orgA, userId: userA };
const actorB = { orgId: orgB, userId: userB };

const sent: string[] = [];
const dispatcher = new AlertDispatcher({
  pool: plans.pool,
  logger: createLogger({ name: 'teste', level: 'silent' }),
  appUrl: 'https://app.exemplo.test',
  telegram: { sendMessage: async (_c, html) => void sent.push(html), getUpdates: async () => [] },
});
const service = new MaintenanceWindowsService({ pool: plans.pool });

const utc = (deltaMin: number) =>
  new Date(Date.now() + deltaMin * 60_000).toISOString().slice(0, 16);
const windowNow = (
  target: SaveMaintenanceWindowRequest['target'],
  over: Partial<SaveMaintenanceWindowRequest> = {},
): SaveMaintenanceWindowRequest => ({
  name: 'Troca de disco',
  target,
  schedule: { kind: 'once', timezone: 'UTC', start: utc(-60), end: utc(60) },
  ...over,
});
const inOrgA = <T extends object>(sql: string, params: unknown[] = []) =>
  withTenant(app, { orgId: orgA }, async ({ client }) => {
    const { rows } = await client.query(sql, params);
    return rows as T[];
  });

async function open(id: string, ruleId = 'DB-001', instance = bank[orgA]!) {
  await inOrgA(
    `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
       rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
       recommendation, params, first_seen_at, last_seen_at, occurrences)
     VALUES ($1, $2, $3, $4, 1, 19, $5, 's', 'CRITICAL', 'disponibilidade', 'NEW', 't', 'x', 'r',
       '{}', now() - interval '10 minutes', now(), 1)`,
    [id, orgA, instance, ruleId, `${ruleId}:${id}`],
  );
  await event(id, 'opened');
}
const event = (id: string, kind: string) =>
  inOrgA(
    `INSERT INTO alert_events (id, organization_id, finding_id, kind, severity, created_at)
     VALUES ($1, $2, $3, $4, 'CRITICAL', now() - interval '1 minute')`,
    [newId(), orgA, id, kind],
  );
async function resolve(id: string) {
  await inOrgA(`UPDATE findings SET status = 'RESOLVED', resolved_at = now() WHERE id = $1`, [id]);
  await event(id, 'resolved');
}

describe.skipIf(!hasPostgres)('janelas de manutenção com PostgreSQL real', () => {
  beforeAll(async () => {
    await resetSchema(migrator);
    await runMigrations(migrator);
    for (const [org, user, email] of [
      [orgA, userA, 'ana@exemplo.test'],
      [orgB, userB, 'bia@exemplo.test'],
    ] as const) {
      await app.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified_at)
         VALUES ($1, $2, 'Pessoa', 'x', now())`,
        [user, email],
      );
      await withTenant(app, { orgId: org, userId: user }, async ({ client }) => {
        await client.query(
          'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
          [org, email, `org-${org}`, user],
        );
        await client.query(
          `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
          [newId(), org, user],
        );
        await client.query(
          `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
           VALUES ($1, $2, 'srv01', 'linux', $3, now())`,
          [agent[org], org, user],
        );
        for (const [id, name] of [[bank[org], 'ERP'], ...(org === orgA ? [[bank2, 'Loja']] : [])]) {
          await client.query(
            `INSERT INTO database_instances (id, organization_id, agent_id, name, engine,
               environment, collection_interval_seconds, created_by)
             VALUES ($1, $2, $3, $4, 'postgresql', 'production', 60, $5)`,
            [id, org, agent[org], name, user],
          );
        }
      });
    }
    await inOrgA(
      `INSERT INTO alert_destinations (id, organization_id, kind, name, telegram_chat_id, created_by)
       VALUES ($1, $2, 'telegram', 'Plantão', '100', $3)`,
      [newId(), orgA, userA],
    );
  });
  beforeEach(async () => {
    sent.length = 0;
    if ((await service.list(actorA)).items.length) {
      await inOrgA('DELETE FROM maintenance_windows');
    }
  });
  afterAll(async () => {
    await app.end();
    await migrator.end();
  });

  const instanceA = () => ({ type: 'instance', id: bank[orgA]! }) as const;
  const serverA = () => ({ type: 'server', id: agent[orgA]! }) as const;

  it('janela semanal: fuso, virada da meia-noite e dia de início', async () => {
    const w = await service.create(
      actorA,
      windowNow(serverA(), {
        schedule: {
          kind: 'weekly',
          timezone: 'America/Sao_Paulo',
          weekdays: [6], // sábado, 22:00 às 02:00 de domingo (UTC-3)
          startTime: '22:00',
          endTime: '02:00',
        },
      }),
    );
    const at = async (iso: string) => {
      const [r] = await inOrgA<{ u: Date | null }>(
        'SELECT maintenance_until(w, $2) AS u FROM maintenance_windows w WHERE id = $1',
        [w.id, iso],
      );
      return r!.u?.toISOString() ?? null;
    };
    const end = '2026-12-27T05:00:00.000Z';
    expect(await at('2026-12-27T00:59:00Z')).toBeNull(); // sábado 21:59
    expect(await at('2026-12-27T01:00:00Z')).toBe(end); // sábado 22:00
    expect(await at('2026-12-27T04:59:00Z')).toBe(end); // domingo 01:59
    expect(await at('2026-12-27T05:00:00Z')).toBeNull(); // domingo 02:00
    expect(await at('2026-12-28T02:00:00Z')).toBeNull(); // domingo 23:00
  });

  it('horário de verão: a janela segue o relógio do lugar, não o deslocamento', async () => {
    const w = await service.create(
      actorA,
      windowNow(serverA(), {
        schedule: {
          kind: 'weekly',
          timezone: 'America/New_York',
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          startTime: '09:00',
          endTime: '10:00',
        },
      }),
    );
    const [r] = await inOrgA<{ winter: Date; summer: Date }>(
      `SELECT maintenance_until(w, '2026-01-15T14:30Z') AS winter,
              maintenance_until(w, '2026-07-15T13:30Z') AS summer
         FROM maintenance_windows w WHERE id = $1`,
      [w.id],
    );
    expect(r!.winter.toISOString()).toBe('2026-01-15T15:00:00.000Z');
    expect(r!.summer.toISOString()).toBe('2026-07-15T14:00:00.000Z');
  });

  it('segura o alerta na janela e o envia quando ela acaba, se o problema continua', async () => {
    const w = await service.create(actorA, windowNow(instanceA()));
    expect(w).toMatchObject({ state: 'active', createdBy: 'Pessoa', target: { name: 'ERP' } });
    const [still, gone] = [newId(), newId()];
    await open(still);
    await open(gone, 'DB-002');
    await dispatcher.runOnce();
    expect(sent).toEqual([]);
    // Segurado não fica voltando a cada rodada.
    const { rows } = await app.query('SELECT 1 FROM advisor.organizations_with_due_alerts(0)');
    expect(rows).toEqual([]);

    await resolve(gone);
    await dispatcher.runOnce();
    await service.remove(actorA, w.id);
    await dispatcher.runOnce();
    await dispatcher.runOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('O banco está fora do ar');
    expect(sent[0]).not.toContain('Resolvido');
    await resolve(still);
    await dispatcher.runOnce();
    expect(sent[1]).toContain('Resolvido');
  });

  it('avisado antes da janela e resolvido dentro dela: o "resolvido" sai no fim', async () => {
    const id = newId();
    await open(id);
    await dispatcher.runOnce();
    expect(sent).toHaveLength(1);
    const w = await service.create(actorA, windowNow(serverA()));
    await resolve(id);
    await dispatcher.runOnce();
    expect(sent).toHaveLength(1);
    // Encurtar a janela também solta.
    await service.update(actorA, w.id, {
      ...windowNow(serverA()),
      schedule: { kind: 'once', timezone: 'UTC', start: utc(30), end: utc(60) },
    });
    await dispatcher.runOnce();
    expect(sent[1]).toContain('Resolvido');
  });

  it('janela do banco não cala outro banco nem a máquina; a do servidor cala tudo', async () => {
    const w = await service.create(actorA, windowNow(instanceA()));
    await open(newId(), 'DB-014');
    await open(newId(), 'DB-001', bank2);
    await dispatcher.runOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Servidor: srv01');
    expect(sent[0]).toContain('Banco: Loja');

    await service.update(actorA, w.id, windowNow(serverA()));
    await open(newId(), 'DB-014');
    await open(newId(), 'DB-001', bank2);
    await dispatcher.runOnce();
    expect(sent).toHaveLength(1);
    await inOrgA('UPDATE alert_events SET processed_at = now() WHERE processed_at IS NULL');
  });

  it('recusa horário no passado, fuso que o banco não conhece e alvo de outra organização', async () => {
    const past = { kind: 'once', timezone: 'UTC', start: utc(-120), end: utc(-60) } as const;
    await expect(
      service.create(actorA, windowNow(serverA(), { schedule: past })),
    ).rejects.toMatchObject({ code: 'MAINTENANCE_SCHEDULE_INVALID' });
    await expect(
      service.create(actorA, windowNow(serverA(), { schedule: { ...past, timezone: 'Lua/Mar' } })),
    ).rejects.toMatchObject({ code: 'MAINTENANCE_SCHEDULE_INVALID' });
    for (const target of [
      { type: 'server', id: agent[orgB]! },
      { type: 'instance', id: bank[orgB]! },
    ] as const) {
      await expect(service.create(actorA, windowNow(target))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    expect((await service.list(actorA)).items).toEqual([]);
  });

  it('uma organização não vê nem muda a janela da outra', async () => {
    const w = await service.create(actorA, windowNow(serverA()));
    expect((await service.list(actorB)).items).toEqual([]);
    await expect(service.remove(actorB, w.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      service.update(actorB, w.id, windowNow({ type: 'server', id: agent[orgB]! })),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await app.query('SELECT 1 FROM advisor.maintenance_windows')).rows).toEqual([]);
    // Nem gravando direto: o RLS e a chave composta recusam.
    await expect(
      withTenant(app, { orgId: orgB }, ({ client }) =>
        client.query(
          `INSERT INTO maintenance_windows (id, organization_id, agent_id, name, kind, timezone,
             starts_at, ends_at, created_by)
           VALUES ($1, $2, $3, 'x', 'once', 'UTC', now(), now() + interval '1 hour', $4)`,
          [newId(), orgB, agent[orgA], userB],
        ),
      ),
    ).rejects.toThrow();
  });

  it('auditoria: quem criou, mudou e apagou, com o antes e o depois', async () => {
    const w = await service.create(actorA, windowNow(serverA()));
    await service.update(actorA, w.id, windowNow(serverA(), { name: 'Novo nome' }));
    await service.remove(actorA, w.id);
    const rows = await inOrgA<{ action: string; actor_id: string; metadata: never }>(
      'SELECT action, actor_id, metadata FROM audit_logs WHERE target_id = $1 ORDER BY id',
      [w.id],
    );
    expect(rows.map((r) => r.action)).toEqual([
      'maintenance_window.created',
      'maintenance_window.updated',
      'maintenance_window.removed',
    ]);
    expect(new Set(rows.map((r) => r.actor_id))).toEqual(new Set([userA]));
    expect(rows[1]!.metadata).toMatchObject({
      before: { name: 'Troca de disco' },
      after: { name: 'Novo nome' },
    });
  });

  it('toda consulta tem índice; o expurgo apaga as janelas em cascata', async () => {
    expect(await plans.unindexed()).toEqual([]);
    await service.create(actorA, windowNow(serverA()));
    await service.create(actorA, windowNow(instanceA()));
    await inOrgA(
      `UPDATE organizations SET status = 'closed', closed_at = now() - interval '31 days',
              purge_after = now() - interval '1 day' WHERE id = $1`,
      [orgA],
    );
    expect(await purgeClosedOrganizations(app)).toEqual([orgA]);
  });
});
