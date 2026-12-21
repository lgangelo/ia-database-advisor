import type { AuthService, IssuedSession } from '@advisor/auth';
import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp } from '../test/harness';

// AuthService falso: aqui testamos só o comportamento HTTP (cookies, CSRF, proteção de rotas).
const user = {
  id: '0193f6c2-0000-7000-8000-0000000000a1',
  email: 'ana@x.com',
  name: 'Ana',
  emailVerified: true,
};
const session = (n: number): IssuedSession => ({
  user,
  sessionId: `s${n}`,
  accessToken: `access-${n}`,
  accessExpiresAt: new Date('2026-12-20T12:10:00Z'),
  refreshToken: `refresh-${n}`,
  refreshExpiresAt: new Date('2027-01-19T12:00:00Z'),
});
const calls: string[] = [];
const FAMILY_OTHER = '0193a000-0000-7000-8000-000000000001';
const FAMILY_CURRENT = '0193a000-0000-7000-8000-000000000002';
const fakeAuth: Pick<AuthService, keyof AuthService> = {
  register: async () => void calls.push('register'),
  verifyEmail: async () => void calls.push('verify'),
  resendVerification: async (input) => void calls.push(`resend:${input.email}`),
  requestPasswordReset: async (input) => void calls.push(`forgot:${input.email}`),
  resetPassword: async (input) => {
    if (input.token !== 'r'.repeat(43)) {
      throw new AppError('validation', ErrorCodes.AUTH_TOKEN_INVALID, 'Link inválido ou expirado.');
    }
    calls.push('reset');
  },
  login: async (input) => {
    if (input.password !== 'senha-correta') {
      throw new AppError(
        'unauthenticated',
        ErrorCodes.AUTH_INVALID_CREDENTIALS,
        'E-mail ou senha inválidos.',
      );
    }
    return session(1);
  },
  refresh: async (token) => {
    if (token === 'refresh-corrida') {
      throw new AppError('conflict', ErrorCodes.AUTH_REFRESH_CONCURRENT, 'Renovada em outra aba.');
    }
    if (token === 'refresh-falha-infra') throw new Error('banco fora do ar');
    if (token !== 'refresh-1')
      throw new AppError('unauthenticated', ErrorCodes.AUTH_SESSION_REVOKED, 'Sessão encerrada.');
    return session(2);
  },
  logout: async (sid) => void calls.push(`logout:${sid}`),
  authenticate: async (token) => {
    if (!token.startsWith('access-')) {
      throw new AppError(
        'unauthenticated',
        ErrorCodes.AUTH_UNAUTHENTICATED,
        'Sessão inválida ou expirada.',
      );
    }
    return { userId: user.id, sessionId: `s${token.slice(7)}` };
  },
  me: async () => ({ user, memberships: [] }),
  listSessions: async (_userId, current) => ({
    items: [
      {
        id: 'f-atual',
        current: current === 's1',
        userAgent: 'Mozilla/5.0',
        ip: '203.0.113.7',
        createdAt: '2026-12-01T12:00:00.000Z',
        lastSeenAt: '2026-12-01T12:00:00.000Z',
        expiresAt: '2026-12-31T12:00:00.000Z',
      },
    ],
  }),
  revokeSession: async (_userId, familyId) => {
    if (familyId !== FAMILY_OTHER && familyId !== FAMILY_CURRENT) {
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Sessão não encontrada.');
    }
    calls.push(`revoke:${familyId}`);
    return { current: familyId === FAMILY_CURRENT };
  },
  revokeOtherSessions: async (_userId, current) => {
    calls.push(`revoke-others:${current}`);
    return { revoked: 2 };
  },
};

// O harness usa COOKIE_SECURE=true: access e CSRF saem com o prefixo __Host-.
const ACCESS = '__Host-adv_access';
const CSRF = '__Host-adv_csrf';

let h: Harness;
const http = () => request(h.app.getHttpServer());

function cookieMap(res: request.Response): Record<string, string> {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return Object.fromEntries((raw ?? []).map((c) => [c.split('=')[0]!, c]));
}

async function loggedIn() {
  const res = await http()
    .post('/api/v1/auth/login')
    .send({ email: 'ana@x.com', password: 'senha-correta' })
    .expect(200);
  const c = cookieMap(res);
  const csrf = /__Host-adv_csrf=([^;]+)/.exec(c[CSRF]!)![1]!;
  return {
    cookie: [`__Host-adv_access=access-1`, `adv_refresh=refresh-1`, `__Host-adv_csrf=${csrf}`].join(
      '; ',
    ),
    csrf,
    res,
  };
}

beforeAll(async () => {
  h = await startTestApp({ authService: fakeAuth });
});
afterAll(async () => {
  await h.app.close();
});

describe('cadastro e verificação', () => {
  it('cadastro responde 202 neutro', async () => {
    await http()
      .post('/api/v1/auth/register')
      .send({ email: 'ana@x.com', password: 'senha-bem-longa', name: 'Ana' })
      .expect(202, { status: 'pending_verification' });
  });

  it('cadastro com senha curta → 400 com o campo', async () => {
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email: 'ana@x.com', password: 'curta', name: 'Ana' });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].path).toBe('password');
  });

  it('verificação de e-mail responde 204', async () => {
    await http()
      .post('/api/v1/auth/verify-email')
      .send({ token: 'x'.repeat(43) })
      .expect(204);
  });
});

describe('reenvio da verificação', () => {
  it('sempre 202 e normaliza o e-mail', async () => {
    const res = await http()
      .post('/api/v1/auth/verify-email/resend')
      .send({ email: ' Bia@Exemplo.test ' })
      .expect(202);
    expect(res.body).toEqual({ status: 'verification_resent' });
    expect(calls).toContain('resend:bia@exemplo.test');
  });

  it('e-mail inválido → 400', async () => {
    await http().post('/api/v1/auth/verify-email/resend').send({ email: 'x' }).expect(400);
  });
});

describe('redefinição de senha', () => {
  it('pedido responde 202 neutro e normaliza o e-mail', async () => {
    await http()
      .post('/api/v1/auth/password/forgot')
      .send({ email: '  Ana@X.com ' })
      .expect(202, { status: 'reset_requested' });
    expect(calls).toContain('forgot:ana@x.com');
  });

  it('pedido com e-mail inválido → 400', async () => {
    const res = await http().post('/api/v1/auth/password/forgot').send({ email: 'nao-e-email' });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].path).toBe('email');
  });

  it('nova senha curta → 400 com o campo, sem chamar o serviço', async () => {
    const before = calls.length;
    const res = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token: 'r'.repeat(43), password: 'curta' });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].path).toBe('password');
    expect(calls.length).toBe(before);
  });

  it('token inválido → 400 AUTH_TOKEN_INVALID', async () => {
    const res = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token: 'x'.repeat(43), password: 'nova-senha-bem-longa' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('AUTH_TOKEN_INVALID');
  });

  it('redefinição ok → 204 e apaga os cookies deste navegador', async () => {
    const res = await http()
      .post('/api/v1/auth/password/reset')
      .send({ token: 'r'.repeat(43), password: 'nova-senha-bem-longa' })
      .expect(204);
    expect(cookieMap(res)[ACCESS]).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(cookieMap(res).adv_refresh).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe('login e cookies', () => {
  it('define cookies HttpOnly/Secure/SameSite e o CSRF legível pelo app', async () => {
    const { res } = await loggedIn();
    expect(res.body).toEqual({ user });
    const c = cookieMap(res);
    expect(c[ACCESS]).toMatch(/HttpOnly/);
    expect(c[ACCESS]).toMatch(/Secure/);
    expect(c[ACCESS]).toMatch(/SameSite=Lax/);
    expect(c.adv_refresh).toMatch(/HttpOnly/);
    expect(c.adv_refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(c.adv_refresh).toMatch(/SameSite=Strict/);
    expect(c[CSRF]).not.toMatch(/HttpOnly/);
    // __Host- exige Path=/ e nenhum Domain (o navegador recusa o cookie se faltar algum).
    for (const name of [ACCESS, CSRF]) {
      expect(c[name]).toMatch(/Path=\/(;|$)/);
      expect(c[name]).not.toMatch(/Domain=/i);
    }
    // O token nunca aparece no corpo da resposta.
    expect(JSON.stringify(res.body)).not.toContain('access-1');
  });

  it('senha errada → 401 genérico e nenhum cookie', async () => {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'ana@x.com', password: 'errada' })
      .expect(401);
    expect(res.body.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('rotas protegidas por padrão', () => {
  it('sem sessão → 401', async () => {
    const res = await http().get('/api/v1/me').expect(401);
    expect(res.body.code).toBe('AUTH_UNAUTHENTICATED');
  });

  it('com sessão → 200', async () => {
    const { cookie } = await loggedIn();
    const res = await http().get('/api/v1/me').set('Cookie', cookie).expect(200);
    expect(res.body.user.email).toBe('ana@x.com');
  });

  it('access token inválido → 401', async () => {
    await http().get('/api/v1/me').set('Cookie', '__Host-adv_access=forjado').expect(401);
  });
});

describe('CSRF', () => {
  it('logout sem cabeçalho CSRF → 403', async () => {
    const { cookie } = await loggedIn();
    const res = await http().post('/api/v1/auth/logout').set('Cookie', cookie).expect(403);
    expect(res.body.code).toBe('CSRF_INVALID');
  });

  it('logout com CSRF errado → 403', async () => {
    const { cookie } = await loggedIn();
    await http()
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'outro')
      .expect(403);
  });

  it('CSRF com bytes não ASCII e mesmo tamanho em caracteres → 403, não 500', async () => {
    await http()
      .post('/api/v1/auth/logout')
      .set('Cookie', '__Host-adv_access=access-1; __Host-adv_csrf=abcd')
      .set('X-CSRF-Token', 'abc\u00e9')
      .expect(403);
  });

  it('em HTTPS, um adv_csrf sem prefixo (plantável por subdomínio) não vale como CSRF', async () => {
    await http()
      .post('/api/v1/auth/logout')
      .set('Cookie', `${ACCESS}=access-1; adv_csrf=plantado`)
      .set('X-CSRF-Token', 'plantado')
      .expect(403);
  });

  it('sessão antiga (adv_access sem prefixo) em HTTPS: precisa de novo login', async () => {
    await http().get('/api/v1/me').set('Cookie', 'adv_access=access-1').expect(401);
  });

  it('logout com CSRF correto → 204 e cookies apagados', async () => {
    const { cookie, csrf } = await loggedIn();
    const res = await http()
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(204);
    expect(calls).toContain('logout:s1');
    expect(cookieMap(res)[ACCESS]).toMatch(/Expires=Thu, 01 Jan 1970/);
    // Também apaga os nomes antigos, sem prefixo, que um navegador ainda possa ter.
    expect(cookieMap(res).adv_access).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(cookieMap(res).adv_csrf).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe('sessões ativas (E01-22)', () => {
  // Cookies de uma sessão já aberta, sem passar pelo login (que tem rate limit de 10/min).
  const asLoggedIn = () => ({
    cookie: '__Host-adv_access=access-1; adv_refresh=refresh-1; __Host-adv_csrf=csrf-teste',
    csrf: 'csrf-teste',
  });

  it('lista as sessões e marca a atual; sem login → 401', async () => {
    await http().get('/api/v1/me/sessions').expect(401);
    const { cookie } = asLoggedIn();
    const res = await http().get('/api/v1/me/sessions').set('Cookie', cookie).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].current).toBe(true);
  });

  it('encerrar sessão exige CSRF', async () => {
    const { cookie } = asLoggedIn();
    await http().delete(`/api/v1/me/sessions/${FAMILY_OTHER}`).set('Cookie', cookie).expect(403);
    await http().post('/api/v1/me/sessions/revoke-others').set('Cookie', cookie).expect(403);
  });

  it('encerrar outra sessão → 204 sem apagar os cookies deste navegador', async () => {
    const { cookie, csrf } = asLoggedIn();
    const res = await http()
      .delete(`/api/v1/me/sessions/${FAMILY_OTHER}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(204);
    expect(calls).toContain(`revoke:${FAMILY_OTHER}`);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('encerrar a sessão atual apaga os cookies', async () => {
    const { cookie, csrf } = asLoggedIn();
    const res = await http()
      .delete(`/api/v1/me/sessions/${FAMILY_CURRENT}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(204);
    expect(cookieMap(res)[ACCESS]).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('sessão desconhecida → 404', async () => {
    const { cookie, csrf } = asLoggedIn();
    const res = await http()
      .delete('/api/v1/me/sessions/nao-existe')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('sair dos outros aparelhos mantém a sessão atual', async () => {
    const { cookie, csrf } = asLoggedIn();
    const res = await http()
      .post('/api/v1/me/sessions/revoke-others')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(200);
    expect(res.body).toEqual({ revoked: 2 });
    expect(calls).toContain('revoke-others:s1');
  });
});

describe('refresh', () => {
  it('rotaciona os cookies', async () => {
    const { cookie, csrf } = await loggedIn();
    const res = await http()
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .expect(204);
    expect(cookieMap(res)[ACCESS]).toMatch(/^__Host-adv_access=access-2/);
  });

  it('refresh revogado → 401 e limpa os cookies', async () => {
    const { csrf } = await loggedIn();
    const res = await http()
      .post('/api/v1/auth/refresh')
      .set('Cookie', `adv_refresh=roubado; __Host-adv_csrf=${csrf}`)
      .set('X-CSRF-Token', csrf)
      .expect(401);
    expect(res.body.code).toBe('AUTH_SESSION_REVOKED');
    expect(cookieMap(res).adv_refresh).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('corrida entre abas → 409 sem apagar os cookies novos', async () => {
    const res = await http()
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'adv_refresh=refresh-corrida; __Host-adv_csrf=x')
      .set('X-CSRF-Token', 'x')
      .expect(409);
    expect(res.body.code).toBe('AUTH_REFRESH_CONCURRENT');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('erro de infraestrutura → 500 sem deslogar', async () => {
    const res = await http()
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'adv_refresh=refresh-falha-infra; __Host-adv_csrf=x')
      .set('X-CSRF-Token', 'x')
      .expect(500);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('COOKIE_SECURE=auto (túnel HTTPS + testes locais em HTTP)', () => {
  let auto: Harness;
  beforeAll(async () => {
    auto = await startTestApp({ authService: fakeAuth, env: { COOKIE_SECURE: 'auto' } });
  });
  afterAll(async () => {
    await auto.app.close();
  });
  const login = (proto?: string) => {
    const req = request(auto.app.getHttpServer()).post('/api/v1/auth/login');
    if (proto) req.set('X-Forwarded-Proto', proto);
    return req.send({ email: 'ana@x.com', password: 'senha-correta' }).expect(200);
  };

  it('HTTPS informado pelo proxy confiável → cookies Secure, access e CSRF com __Host-', async () => {
    const c = cookieMap(await login('https'));
    expect(c[ACCESS]).toMatch(/Secure/);
    expect(c.adv_refresh).toMatch(/Secure/);
    expect(c[CSRF]).toMatch(/Secure/);
    expect(c.adv_access).toBeUndefined();
  });

  it('HTTP → cookies sem Secure e sem prefixo (__Host- exige Secure)', async () => {
    const c = cookieMap(await login());
    expect(c.adv_access).not.toMatch(/Secure/);
    expect(c.adv_csrf).not.toMatch(/Secure/);
    expect(c[ACCESS]).toBeUndefined();
  });

  it('em http vale o nome sem prefixo; em HTTPS, só o __Host-', async () => {
    const srv = () => request(auto.app.getHttpServer());
    await srv().get('/api/v1/me').set('Cookie', 'adv_access=access-1').expect(200);
    await srv()
      .get('/api/v1/me')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', 'adv_access=access-1')
      .expect(401);
    await srv()
      .get('/api/v1/me')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', `${ACCESS}=access-1`)
      .expect(200);
  });
});
