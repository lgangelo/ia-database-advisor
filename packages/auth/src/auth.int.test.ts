import type { EmailJob } from '@advisor/contracts';
import { FixedClock, createLogger, newId } from '@advisor/core';
import { runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from './auth.service';
import { AuthPolicy, pairLockoutSec } from './policy';

const { migrator, app } = testPools();
const plans = watchPlans(app);
const clock = new FixedClock('2026-12-20T12:00:00Z');
const sent: EmailJob[] = [];
const auth = new AuthService({
  pool: plans.pool,
  clock,
  logger: createLogger({
    name: 'auth-test',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  }),
  outbox: { enqueue: async (job) => void sent.push(job) },
  jwtSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
  appUrl: 'http://app.localhost',
});

const tokenFromLastEmail = () =>
  new URLSearchParams(new URL(sent.at(-1)!.data.verificationUrl!).hash.slice(1)).get('token')!;

/**
 * Lê a auditoria inteira, inclusive eventos globais (organization_id NULL), que nenhum
 * contexto de tenant enxerga por RLS. Só em teste: o dono da tabela (migrator) desliga o
 * FORCE dentro de uma transação que é desfeita no fim.
 */
async function readAllAudit(): Promise<{ action: string; metadata: string }[]> {
  const client = await migrator.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE advisor.audit_logs NO FORCE ROW LEVEL SECURITY');
    const { rows } = await client.query<{ action: string; metadata: string }>(
      'SELECT action, metadata::text AS metadata FROM advisor.audit_logs ORDER BY occurred_at, action',
    );
    return rows;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function auditActions(): Promise<string[]> {
  return (await readAllAudit()).map((r) => r.action);
}

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
});
afterAll(async () => {
  await app.end();
  await migrator.end();
});
beforeEach(() => {
  sent.length = 0;
});

describe('cadastro e verificação de e-mail', () => {
  it('cria o usuário e enfileira o e-mail de verificação com link', async () => {
    await auth.register({ email: 'ana@exemplo.test', password: 'senha-muito-segura', name: 'Ana' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.template).toBe('email_verification');
    expect(sent[0]!.data.verificationUrl).toMatch(
      /^http:\/\/app\.localhost\/verificar-email#token=/,
    );
  });

  it('e-mail repetido: resposta neutra, sem novo e-mail e sem alterar a conta', async () => {
    await auth.register({
      email: 'ana@exemplo.test',
      password: 'outra-senha-qualquer',
      name: 'Outra',
    });
    expect(sent).toHaveLength(0);
    await expect(
      auth.login({ email: 'ana@exemplo.test', password: 'outra-senha-qualquer' }),
    ).rejects.toMatchObject({
      code: 'AUTH_INVALID_CREDENTIALS',
    });
  });

  it('verifica o e-mail uma única vez', async () => {
    await auth.register({ email: 'bia@exemplo.test', password: 'senha-muito-segura', name: 'Bia' });
    const token = tokenFromLastEmail();
    await auth.verifyEmail(token);
    await expect(auth.verifyEmail(token)).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
    const s = await auth.login({ email: 'bia@exemplo.test', password: 'senha-muito-segura' });
    expect(s.user.emailVerified).toBe(true);
  });

  it('link expirado não verifica', async () => {
    await auth.register({
      email: 'caio@exemplo.test',
      password: 'senha-muito-segura',
      name: 'Caio',
    });
    const token = tokenFromLastEmail();
    clock.advance((AuthPolicy.emailVerificationTtlSec + 1) * 1000);
    try {
      await expect(auth.verifyEmail(token)).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });
});

describe('login, bloqueio e sessão', () => {
  it('login devolve sessão válida e senha errada dá erro genérico', async () => {
    const s = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    expect(await auth.authenticate(s.accessToken)).toEqual({
      userId: s.user.id,
      sessionId: s.sessionId,
    });
    await expect(
      auth.login({ email: 'ana@exemplo.test', password: 'errada-123456' }),
    ).rejects.toMatchObject({
      code: 'AUTH_INVALID_CREDENTIALS',
    });
    await expect(
      auth.login({ email: 'ninguem@exemplo.test', password: 'qualquer-1234' }),
    ).rejects.toMatchObject({
      code: 'AUTH_INVALID_CREDENTIALS',
    });
  });

  it('bloqueia o par (conta, IP) após 5 senhas erradas, sem trancar a conta para outros IPs', async () => {
    await auth.register({
      email: 'duda@exemplo.test',
      password: 'senha-muito-segura',
      name: 'Duda',
    });
    const atacante = { ip: '198.51.100.9' };
    for (let i = 0; i < AuthPolicy.maxFailedLogins; i++) {
      await expect(
        auth.login({ email: 'duda@exemplo.test', password: `errada-${i}-xxxxx` }, atacante),
      ).rejects.toBeTruthy();
    }
    // Do IP do atacante, nem a senha certa entra (mesma resposta genérica).
    await expect(
      auth.login({ email: 'duda@exemplo.test', password: 'senha-muito-segura' }, atacante),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
    // A dona da conta, de outro IP, entra normalmente.
    const s = await auth.login(
      { email: 'duda@exemplo.test', password: 'senha-muito-segura' },
      { ip: '203.0.113.50' },
    );
    expect(s.user.email).toBe('duda@exemplo.test');
    // O atraso do atacante é curto e progressivo: passa depois de pairLockoutSec(5).
    clock.advance((pairLockoutSec(AuthPolicy.maxFailedLogins) + 1) * 1000);
    try {
      const s2 = await auth.login(
        { email: 'duda@exemplo.test', password: 'senha-muito-segura' },
        atacante,
      );
      expect(s2.user.email).toBe('duda@exemplo.test');
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });

  it('IPv6: trocar de endereço dentro do mesmo /64 não escapa do bloqueio do par', async () => {
    await auth.register({ email: 'v6@exemplo.test', password: 'senha-muito-segura', name: 'V6' });
    for (let i = 0; i < AuthPolicy.maxFailedLogins; i++) {
      await expect(
        auth.login(
          { email: 'v6@exemplo.test', password: `errada-${i}-xxxxx` },
          { ip: `2001:db8:7:7::${i + 1}` },
        ),
      ).rejects.toBeTruthy();
    }
    await expect(
      auth.login(
        { email: 'v6@exemplo.test', password: 'senha-muito-segura' },
        { ip: '2001:db8:7:7:abcd::1' },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
  });

  it('teto global por conta: alerta e bloqueia IPs novos, mas não o IP que já entrou', async () => {
    // Teto baixo só neste teste (o padrão é AuthPolicy.accountMaxFailedLogins).
    const alerts: string[] = [];
    const strict = new AuthService({
      pool: plans.pool,
      clock,
      logger: createLogger({
        name: 'auth-test',
        destination: new Writable({
          write: (c, _e, cb) => void (alerts.push(String(c)), cb()),
        }),
      }),
      outbox: { enqueue: async (job) => void sent.push(job) },
      jwtSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
      appUrl: 'http://app.localhost',
      policy: { ...AuthPolicy, accountMaxFailedLogins: 6 },
    });
    await strict.register({
      email: 'teto@exemplo.test',
      password: 'senha-muito-segura',
      name: 'T',
    });
    const casa = { ip: '203.0.113.77' };
    await strict.login({ email: 'teto@exemplo.test', password: 'senha-muito-segura' }, casa);
    // 6 IPs diferentes, uma falha cada: nenhum par chega ao limite, mas a conta chega ao teto.
    for (let i = 0; i < 6; i++) {
      await expect(
        strict.login(
          { email: 'teto@exemplo.test', password: `errada-${i}-xxxxx` },
          { ip: `198.51.100.${i + 10}` },
        ),
      ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
    }
    expect(alerts.some((l) => l.includes('auth.login_account_ceiling'))).toBe(true);
    // IP novo, mesmo com a senha certa: bloqueado.
    await expect(
      strict.login(
        { email: 'teto@exemplo.test', password: 'senha-muito-segura' },
        { ip: '192.0.2.1' },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
    // IP que já entrou nessa conta: continua entrando.
    const s = await strict.login(
      { email: 'teto@exemplo.test', password: 'senha-muito-segura' },
      casa,
    );
    expect(s.user.email).toBe('teto@exemplo.test');
  });

  it('tentativas erradas em paralelo também contam todas para o bloqueio', async () => {
    await auth.register({
      email: 'paralelo@exemplo.test',
      password: 'senha-muito-segura',
      name: 'P',
    });
    await Promise.allSettled(
      Array.from({ length: AuthPolicy.maxFailedLogins }, (_, i) =>
        auth.login({ email: 'paralelo@exemplo.test', password: `errada-${i}-paralela` }),
      ),
    );
    await expect(
      auth.login({ email: 'paralelo@exemplo.test', password: 'senha-muito-segura' }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
  });

  it('refresh rotaciona: o token antigo deixa de valer', async () => {
    const s1 = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    const s2 = await auth.refresh(s1.refreshToken);
    expect(s2.refreshToken).not.toBe(s1.refreshToken);
    await expect(auth.authenticate(s1.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    expect((await auth.authenticate(s2.accessToken)).sessionId).toBe(s2.sessionId);
  });

  it('duas abas renovando juntas: a segunda recebe 409 e a família continua valendo', async () => {
    const s1 = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    const s2 = await auth.refresh(s1.refreshToken);
    await expect(auth.refresh(s1.refreshToken)).rejects.toMatchObject({
      code: 'AUTH_REFRESH_CONCURRENT',
    });
    await expect(auth.authenticate(s2.accessToken)).resolves.toBeTruthy();
    await expect(auth.refresh(s2.refreshToken)).resolves.toBeTruthy();
  });

  it('reuso de refresh já rotacionado (fora da janela) revoga a família inteira', async () => {
    const s1 = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    const s2 = await auth.refresh(s1.refreshToken);
    clock.advance((AuthPolicy.refreshReuseGraceSec + 1) * 1000);
    try {
      await expect(auth.refresh(s1.refreshToken)).rejects.toMatchObject({
        code: 'AUTH_SESSION_REVOKED',
      });
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
    // A sessão legítima mais nova também caiu (o atacante e a vítima precisam logar de novo).
    await expect(auth.authenticate(s2.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    await expect(auth.refresh(s2.refreshToken)).rejects.toMatchObject({
      code: 'AUTH_SESSION_REVOKED',
    });
    expect(await auditActions()).toContain('auth.refresh_reuse_detected');
  });

  it('logout encerra a sessão na hora (access token deixa de valer)', async () => {
    const s = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    await auth.logout(s.sessionId, s.user.id);
    await expect(auth.authenticate(s.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    await expect(auth.refresh(s.refreshToken)).rejects.toMatchObject({
      code: 'AUTH_SESSION_REVOKED',
    });
  });

  it('refresh expirado é recusado', async () => {
    const s = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    clock.advance((AuthPolicy.refreshTokenTtlSec + 1) * 1000);
    try {
      await expect(auth.refresh(s.refreshToken)).rejects.toMatchObject({
        code: 'AUTH_UNAUTHENTICATED',
      });
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });
});

describe('me', () => {
  it('lista só as organizações ativas do usuário', async () => {
    const s = await auth.login({ email: 'ana@exemplo.test', password: 'senha-muito-segura' });
    const orgId = newId();
    await withTenant(app, { orgId, userId: s.user.id }, async ({ client }) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, 'Acme', 'acme', $2)`,
        [orgId, s.user.id],
      );
      await client.query(
        `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
        [newId(), orgId, s.user.id],
      );
    });
    const me = await auth.me(s.user.id);
    expect(me.memberships).toEqual([
      { organization: { id: orgId, name: 'Acme', slug: 'acme', status: 'active' }, role: 'owner' },
    ]);
  });
});

describe('redefinição de senha (E01-21)', () => {
  const resetTokenFromLastEmail = () =>
    new URLSearchParams(new URL(sent.at(-1)!.data.resetUrl!).hash.slice(1)).get('token')!;

  async function newUser(email: string) {
    await auth.register({ email, password: 'senha-muito-segura', name: 'Duda' });
    sent.length = 0;
  }

  it('e-mail desconhecido: resposta neutra e nenhum e-mail', async () => {
    await auth.requestPasswordReset({ email: 'ninguem@exemplo.test' });
    expect(sent).toHaveLength(0);
  });

  it('troca a senha, encerra todas as sessões, desbloqueia e confirma o e-mail', async () => {
    await newUser('duda@exemplo.test');
    const before = await auth.login({ email: 'duda@exemplo.test', password: 'senha-muito-segura' });
    expect(before.user.emailVerified).toBe(false);

    await auth.requestPasswordReset({ email: 'duda@exemplo.test' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.template).toBe('password_reset');
    expect(sent[0]!.data.resetUrl).toMatch(/^http:\/\/app\.localhost\/redefinir-senha#token=/);

    await auth.resetPassword({ token: resetTokenFromLastEmail(), password: 'nova-senha-da-duda' });

    // Sessão anterior (inclusive o refresh) deixou de valer.
    await expect(auth.authenticate(before.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    await expect(auth.refresh(before.refreshToken)).rejects.toMatchObject({
      code: 'AUTH_SESSION_REVOKED',
    });
    await expect(
      auth.login({ email: 'duda@exemplo.test', password: 'senha-muito-segura' }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
    const after = await auth.login({ email: 'duda@exemplo.test', password: 'nova-senha-da-duda' });
    expect(after.user.emailVerified).toBe(true);
  });

  it('o link vale uma vez só', async () => {
    await newUser('edu@exemplo.test');
    await auth.requestPasswordReset({ email: 'edu@exemplo.test' });
    const token = resetTokenFromLastEmail();
    await auth.resetPassword({ token, password: 'nova-senha-do-edu-1' });
    await expect(
      auth.resetPassword({ token, password: 'nova-senha-do-edu-2' }),
    ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
  });

  it('link expirado é recusado', async () => {
    await newUser('fabi@exemplo.test');
    await auth.requestPasswordReset({ email: 'fabi@exemplo.test' });
    const token = resetTokenFromLastEmail();
    clock.advance((AuthPolicy.passwordResetTtlSec + 1) * 1000);
    try {
      await expect(
        auth.resetPassword({ token, password: 'nova-senha-da-fabi' }),
      ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });

  it('um pedido por minuto; o pedido novo invalida o link anterior', async () => {
    await newUser('gabi@exemplo.test');
    await auth.requestPasswordReset({ email: 'gabi@exemplo.test' });
    const first = resetTokenFromLastEmail();
    await auth.requestPasswordReset({ email: 'gabi@exemplo.test' });
    expect(sent).toHaveLength(1); // dentro do intervalo: nenhum e-mail novo

    clock.advance((AuthPolicy.passwordResetCooldownSec + 1) * 1000);
    try {
      await auth.requestPasswordReset({ email: 'gabi@exemplo.test' });
      expect(sent).toHaveLength(2);
      const second = resetTokenFromLastEmail();
      await expect(
        auth.resetPassword({ token: first, password: 'nova-senha-da-gabi' }),
      ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
      await auth.resetPassword({ token: second, password: 'nova-senha-da-gabi' });
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });

  it('desbloqueia a conta bloqueada por senhas erradas', async () => {
    await newUser('hugo@exemplo.test');
    for (let i = 0; i < AuthPolicy.maxFailedLogins; i++) {
      await auth.login({ email: 'hugo@exemplo.test', password: `errada-${i}` }).catch(() => {});
    }
    await expect(
      auth.login({ email: 'hugo@exemplo.test', password: 'senha-muito-segura' }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID_CREDENTIALS' });
    await auth.requestPasswordReset({ email: 'hugo@exemplo.test' });
    await auth.resetPassword({ token: resetTokenFromLastEmail(), password: 'nova-senha-do-hugo' });
    await auth.login({ email: 'hugo@exemplo.test', password: 'nova-senha-do-hugo' });
  });
});

describe('reenvio da verificação', () => {
  it('reenvia para conta não verificada, respeita o intervalo e invalida o link antigo', async () => {
    await auth.register({ email: 'gil@exemplo.test', password: 'senha-muito-segura', name: 'Gil' });
    const first = tokenFromLastEmail();
    sent.length = 0;

    // Logo após o cadastro: dentro do intervalo, nada é enviado.
    await auth.resendVerification({ email: 'gil@exemplo.test' });
    expect(sent).toHaveLength(0);

    clock.advance((AuthPolicy.emailVerificationResendCooldownSec + 1) * 1000);
    try {
      await auth.resendVerification({ email: 'gil@exemplo.test' });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.template).toBe('email_verification');
      const second = tokenFromLastEmail();
      expect(second).not.toBe(first);
      await expect(auth.verifyEmail(first)).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
      await auth.verifyEmail(second);
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });

  it('conta já verificada ou inexistente: resposta neutra e nenhum e-mail', async () => {
    clock.advance((AuthPolicy.emailVerificationResendCooldownSec + 1) * 1000);
    try {
      await auth.resendVerification({ email: 'gil@exemplo.test' });
      await auth.resendVerification({ email: 'ninguem@exemplo.test' });
      expect(sent).toHaveLength(0);
    } finally {
      clock.set('2026-12-20T12:00:00Z');
    }
  });
});

describe('sessões ativas (E01-22)', () => {
  async function userWithTwoDevices(email: string) {
    await auth.register({ email, password: 'senha-muito-segura', name: 'Eva' });
    const notebook = await auth.login(
      { email, password: 'senha-muito-segura' },
      { userAgent: 'Notebook', ip: '203.0.113.10' },
    );
    const celular = await auth.login(
      { email, password: 'senha-muito-segura' },
      { userAgent: 'Celular', ip: '203.0.113.20' },
    );
    return { notebook, celular };
  }

  it('lista uma linha por aparelho, marca a atual e mantém o id após o refresh', async () => {
    const { notebook } = await userWithTwoDevices('eva@exemplo.test');
    const list = await auth.listSessions(notebook.user.id, notebook.sessionId);
    expect(list.items).toHaveLength(2);
    expect(list.items[0]).toMatchObject({
      current: true,
      userAgent: 'Notebook',
      ip: '203.0.113.10',
    });
    expect(list.items[1]).toMatchObject({ current: false, userAgent: 'Celular' });

    const rotated = await auth.refresh(notebook.refreshToken, { userAgent: 'Notebook' });
    const after = await auth.listSessions(rotated.user.id, rotated.sessionId);
    expect(after.items).toHaveLength(2);
    expect(after.items.find((i) => i.current)!.id).toBe(list.items[0]!.id);
  });

  it('encerrar outro aparelho derruba access e refresh dele, não o atual', async () => {
    const { notebook, celular } = await userWithTwoDevices('ivo@exemplo.test');
    const other = (await auth.listSessions(notebook.user.id, notebook.sessionId)).items.find(
      (i) => !i.current,
    )!;
    const res = await auth.revokeSession(notebook.user.id, other.id, notebook.sessionId);
    expect(res.current).toBe(false);
    await expect(auth.authenticate(celular.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    await expect(auth.refresh(celular.refreshToken)).rejects.toMatchObject({
      code: 'AUTH_SESSION_REVOKED',
    });
    await expect(auth.authenticate(notebook.accessToken)).resolves.toBeTruthy();
    // Já encerrada → NOT_FOUND.
    await expect(
      auth.revokeSession(notebook.user.id, other.id, notebook.sessionId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('não encerra sessão de outro usuário', async () => {
    const a = await userWithTwoDevices('lia@exemplo.test');
    const b = await userWithTwoDevices('rui@exemplo.test');
    const ofB = (await auth.listSessions(b.notebook.user.id, b.notebook.sessionId)).items[0]!;
    await expect(
      auth.revokeSession(a.notebook.user.id, ofB.id, a.notebook.sessionId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      auth.revokeSession(a.notebook.user.id, 'nao-e-uuid', a.notebook.sessionId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(auth.authenticate(b.notebook.accessToken)).resolves.toBeTruthy();
  });

  it('encerrar a sessão atual informa current=true', async () => {
    const { notebook } = await userWithTwoDevices('teo@exemplo.test');
    const mine = (await auth.listSessions(notebook.user.id, notebook.sessionId)).items.find(
      (i) => i.current,
    )!;
    const res = await auth.revokeSession(notebook.user.id, mine.id, notebook.sessionId);
    expect(res.current).toBe(true);
    await expect(auth.authenticate(notebook.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
  });

  it('sair dos outros aparelhos mantém só a sessão atual', async () => {
    const { notebook, celular } = await userWithTwoDevices('ana.s@exemplo.test');
    const res = await auth.revokeOtherSessions(notebook.user.id, notebook.sessionId);
    expect(res.revoked).toBe(1);
    await expect(auth.authenticate(celular.accessToken)).rejects.toMatchObject({
      code: 'AUTH_UNAUTHENTICATED',
    });
    await expect(auth.authenticate(notebook.accessToken)).resolves.toBeTruthy();
    const list = await auth.listSessions(notebook.user.id, notebook.sessionId);
    expect(list.items.map((i) => i.current)).toEqual([true]);
  });
});

describe('auditoria', () => {
  it('registra cadastro, login, falha e logout sem dados sensíveis', async () => {
    const actions = await auditActions();
    for (const a of [
      'user.registered',
      'user.email_verified',
      'auth.login',
      'auth.login_failed',
      'auth.logout',
      'auth.password_reset_requested',
      'auth.password_reset',
      'auth.session_revoked',
      'user.email_verification_resent',
      'auth.sessions_revoked_others',
    ]) {
      expect(actions).toContain(a);
    }
    const rows = await readAllAudit();
    // Nenhuma senha usada nos testes, hash ou token aparece na auditoria ("wrong_password" é só o motivo).
    const all = rows.map((r) => r.metadata).join(' ');
    expect(all).not.toMatch(/senha-muito-segura|outra-senha|errada-|nova-senha|\$argon2|token/i);
  });
});

// Fica por último: cobra o plano de tudo o que os testes acima executaram.
describe('desempenho', () => {
  it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
    expect(plans.seen()).toBeGreaterThan(20);
    expect(await plans.unindexed()).toEqual([]);
  });
});
