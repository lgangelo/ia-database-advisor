import { newId } from '@advisor/core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from './index';
import { runMigrations } from './migrate';
import { withTenant } from './tenant';
import { purgeExpiredAuth } from './purge';
import { resetSchema, testPools } from './test/env';

const { migrator, app } = testPools();

// Duas organizações (A e B), cada uma com seu dono, e um convite pendente em A.
const userA = newId();
const userB = newId();
const orgA = newId();
const orgB = newId();
const inviteHashA = 'hash-convite-a';

async function insertUser(id: string, email: string): Promise<void> {
  await app.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'x')`, [
    id,
    email,
    email,
  ]);
}

async function createOrg(orgId: string, ownerId: string, slug: string): Promise<void> {
  await withTenant(app, { orgId, userId: ownerId }, async ({ client }) => {
    await client.query(
      `INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)`,
      [orgId, slug, slug, ownerId],
    );
    await client.query(
      `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
      [newId(), orgId, ownerId],
    );
    await client.query(
      `INSERT INTO audit_logs (id, organization_id, actor_type, actor_id, action)
       VALUES ($1, $2, 'user', $3, 'organization.created')`,
      [newId(), orgId, ownerId],
    );
  });
}

async function count(client: pg.PoolClient | pg.Pool, sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params);
  return Number(rows[0]!.n);
}

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  await insertUser(userA, 'a@exemplo.test');
  await insertUser(userB, 'b@exemplo.test');
  await createOrg(orgA, userA, 'org-a');
  await createOrg(orgB, userB, 'org-b');
  await withTenant(app, { orgId: orgA }, ({ client }) =>
    client.query(
      `INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'convidado@exemplo.test', 'member', $3, $4, now() + interval '1 day')`,
      [newId(), orgA, inviteHashA, userA],
    ),
  );
});

afterAll(async () => {
  await app.end();
  await migrator.end();
});

describe('migrations', () => {
  it('segunda execução não aplica nada', async () => {
    expect((await runMigrations(migrator)).applied).toEqual([]);
  });

  it('falha se uma migration aplicada for alterada', async () => {
    const { rows } = await migrator.query<{ checksum: string }>(
      `SELECT checksum FROM advisor.schema_migrations WHERE version = '0001'`,
    );
    await migrator.query(
      `UPDATE advisor.schema_migrations SET checksum = 'adulterado' WHERE version = '0001'`,
    );
    try {
      await expect(runMigrations(migrator)).rejects.toMatchObject({
        code: 'MIGRATION_CHECKSUM_MISMATCH',
      });
    } finally {
      await migrator.query(
        `UPDATE advisor.schema_migrations SET checksum = $1 WHERE version = '0001'`,
        [rows[0]!.checksum],
      );
    }
  });
});

describe('papel advisor_app', () => {
  it('não lê a tabela de controle de migrations', async () => {
    await expect(app.query('SELECT * FROM advisor.schema_migrations')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('não altera nem apaga auditoria', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(client.query(`UPDATE audit_logs SET action = 'x'`)).rejects.toMatchObject({
        code: '42501',
      });
    });
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(client.query(`DELETE FROM audit_logs`)).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('não apaga organizações nem memberships', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(client.query(`DELETE FROM memberships`)).rejects.toMatchObject({
        code: '42501',
      });
    });
  });
});

describe('RLS — isolamento entre organizações', () => {
  it('sem contexto, nenhuma linha de tenant é visível (falha fechada)', async () => {
    expect(await count(app, 'organizations')).toBe(0);
    expect(await count(app, 'memberships')).toBe(0);
    expect(await count(app, 'invitations')).toBe(0);
    expect(await count(app, 'audit_logs')).toBe(0);
  });

  it('com a org A ativa, só os dados de A aparecem', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM organizations');
      expect(rows.map((r) => r.id)).toEqual([orgA]);
      expect(await count(client, 'memberships WHERE organization_id = $1', [orgB])).toBe(0);
      expect(await count(client, 'audit_logs WHERE organization_id = $1', [orgB])).toBe(0);
      expect(await count(client, 'invitations')).toBe(1);
    });
  });

  it('com a org B ativa, o convite de A é invisível', async () => {
    await withTenant(app, { orgId: orgB }, async ({ client }) => {
      expect(await count(client, 'invitations')).toBe(0);
    });
  });

  it('não insere dados em outra organização', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(
        client.query(
          `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'admin')`,
          [newId(), orgB, userA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(
        client.query(
          `INSERT INTO audit_logs (id, organization_id, actor_type, action) VALUES ($1, $2, 'system', 'x')`,
          [newId(), orgB],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('não altera outra organização (0 linhas afetadas)', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      const res = await client.query(`UPDATE organizations SET name = 'invadida' WHERE id = $1`, [
        orgB,
      ]);
      expect(res.rowCount).toBe(0);
    });
  });

  it('não move uma membership para outra organização', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      await expect(
        client.query(`UPDATE memberships SET organization_id = $1 WHERE user_id = $2`, [
          orgB,
          userA,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });
});

describe('RLS — contexto de usuário', () => {
  it('o usuário lista só as organizações de que é membro', async () => {
    await withTenant(app, { userId: userA }, async ({ client }) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM organizations');
      expect(rows.map((r) => r.id)).toEqual([orgA]);
      expect(await count(client, 'memberships')).toBe(1);
    });
  });

  it('membership removida deixa de dar acesso à organização', async () => {
    await withTenant(app, { orgId: orgB }, ({ client }) =>
      client.query(
        `INSERT INTO memberships (id, organization_id, user_id, role, status) VALUES ($1, $2, $3, 'member', 'removed')`,
        [newId(), orgB, userA],
      ),
    );
    await withTenant(app, { userId: userA }, async ({ client }) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM organizations');
      expect(rows.map((r) => r.id)).toEqual([orgA]);
    });
  });
});

describe('RLS — aceite de convite', () => {
  it('quem tem o token enxerga apenas aquele convite', async () => {
    await withTenant(
      app,
      { userId: userB, invitationTokenHash: inviteHashA },
      async ({ client }) => {
        expect(await count(client, 'invitations')).toBe(1);
      },
    );
    await withTenant(app, { userId: userB, invitationTokenHash: 'outro' }, async ({ client }) => {
      expect(await count(client, 'invitations')).toBe(0);
    });
  });

  it('só com o token não dá para mudar organização, papel, e-mail nem o hash do convite', async () => {
    for (const set of [
      `organization_id = '${orgB}'`,
      `role = 'admin'`,
      `email = 'atacante@exemplo.test'`,
      `token_hash = 'outro-hash'`,
      `expires_at = now() + interval '100 days'`,
    ]) {
      await expect(
        withTenant(app, { userId: userB, invitationTokenHash: inviteHashA }, ({ client }) =>
          client.query(`UPDATE invitations SET ${set} WHERE token_hash = $1`, [inviteHashA]),
        ),
        set,
      ).rejects.toMatchObject({ code: '42501' });
    }
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      const { rows } = await client.query<{ role: string; organization_id: string }>(
        'SELECT role, organization_id FROM invitations WHERE token_hash = $1',
        [inviteHashA],
      );
      expect(rows).toEqual([{ role: 'member', organization_id: orgA }]);
    });
  });

  it('só com o token, registrar o aceite continua permitido (e só uma vez)', async () => {
    const hash = 'hash-convite-aceite';
    await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query(
        `INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'aceite@exemplo.test', 'viewer', $3, $4, now() + interval '1 day')`,
        [newId(), orgA, hash, userA],
      ),
    );
    const accept = () =>
      withTenant(app, { userId: userB, invitationTokenHash: hash }, ({ client }) =>
        client.query('UPDATE invitations SET accepted_at = now() WHERE token_hash = $1', [hash]),
      );
    expect((await accept()).rowCount).toBe(1);
    await expect(accept()).rejects.toMatchObject({ code: '42501' });
  });
});

describe('contexto não vaza entre transações', () => {
  it('depois de withTenant, a mesma conexão volta a não ver nada', async () => {
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      expect(await count(client, 'organizations')).toBe(1);
    });
    // O pool do app tem uma única conexão: esta query reutiliza a conexão anterior.
    expect(await count(app, 'organizations')).toBe(0);
  });

  it('erro dentro da transação faz rollback e não deixa contexto', async () => {
    await expect(
      withTenant(app, { orgId: orgA }, async ({ client }) => {
        await client.query(`UPDATE organizations SET name = 'temporario' WHERE id = $1`, [orgA]);
        throw new Error('falha proposital');
      }),
    ).rejects.toThrow('falha proposital');
    await withTenant(app, { orgId: orgA }, async ({ client }) => {
      const { rows } = await client.query<{ name: string }>('SELECT name FROM organizations');
      expect(rows[0]!.name).toBe('org-a');
    });
  });
});

describe('Drizzle', () => {
  it('consulta tipada respeita o mesmo isolamento', async () => {
    const rows = await withTenant(app, { orgId: orgB }, ({ db }) =>
      db.select().from(schema.organizations),
    );
    expect(rows.map((r) => r.slug)).toEqual(['org-b']);
  });
});

describe('limpeza de sessões e códigos vencidos (P-37)', () => {
  /** `days`: há quantos dias venceu (negativo = ainda vale). */
  const session = async (name: string, family: string, days: number) => {
    await app.query(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, family_id, expires_at, created_at)
       VALUES ($1, $2, $3, $4, now() - make_interval(days => $5),
               now() - make_interval(days => $5 + 30))`,
      [newId(), userA, name, family, days],
    );
  };
  const code = (table: string, hash: string, days: number) =>
    app.query(
      `INSERT INTO ${table} (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() - make_interval(days => $4))`,
      [newId(), userA, hash, days],
    );
  const names = async (column: string, table: string) =>
    (await app.query<{ n: string }>(`SELECT ${column} AS n FROM ${table} ORDER BY 1`)).rows.map(
      (r) => r.n,
    );

  it('apaga só o que venceu há mais de 30 dias e preserva o início de um login ainda vivo', async () => {
    const [alive, dead, recent] = [newId(), newId(), newId()];
    await session('viva-1-inicio', alive, 90);
    await session('viva-2-meio', alive, 60);
    await session('viva-3-atual', alive, -30);
    await session('morta-1', dead, 90);
    await session('morta-2', dead, 31);
    await session('recente', recent, 29);
    for (const table of ['email_verification_tokens', 'password_reset_tokens']) {
      await code(table, 'velho', 31);
      await code(table, 'novo', 29);
    }

    // Fatias de 1: também prova que a repetição chega ao fim.
    expect(await purgeExpiredAuth(app, 1)).toEqual({
      sessions: 3,
      emailCodes: 1,
      passwordCodes: 1,
    });
    expect(await names('refresh_token_hash', 'sessions')).toEqual([
      'recente',
      'viva-1-inicio',
      'viva-3-atual',
    ]);
    expect(await names('token_hash', 'email_verification_tokens')).toEqual(['novo']);
    expect(await names('token_hash', 'password_reset_tokens')).toEqual(['novo']);
    expect(await purgeExpiredAuth(app)).toEqual({ sessions: 0, emailCodes: 0, passwordCodes: 0 });
  });

  it('a aplicação continua sem poder apagar sessões diretamente', async () => {
    await expect(app.query('DELETE FROM sessions')).rejects.toThrow(/permission denied/);
  });
});

describe('índices', () => {
  // Sem índice na coluna da chave, apagar a linha mãe varre a tabela filha inteira (o expurgo de
  // organização apaga em todas). users fica de fora: usuário nunca é apagado.
  it('toda chave estrangeira para tabela que é apagada tem índice completo', async () => {
    const { rows } = await migrator.query<{ fk: string }>(
      `SELECT c.conrelid::regclass || ' ' || c.conname AS fk
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.connamespace = 'advisor'::regnamespace
          AND c.confrelid <> 'advisor.users'::regclass
          AND NOT EXISTS (
            SELECT 1 FROM pg_index i
             WHERE i.indrelid = c.conrelid AND i.indpred IS NULL AND i.indkey[0] = ANY (c.conkey))
        ORDER BY 1`,
    );
    expect(rows.map((r) => r.fk)).toEqual([]);
  });
});
