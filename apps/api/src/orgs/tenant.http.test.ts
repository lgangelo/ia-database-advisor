import type { AuthService } from '@advisor/auth';
import { ErrorCodes, type Role } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { OrganizationsService } from '@advisor/organizations';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp } from '../test/harness';

// Fakes: o objetivo aqui é o comportamento HTTP do TenantGuard e do @Can.
const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const OTHER = '0193f6c2-0000-7000-8000-00000000000b';
const roles: Record<string, Role> = {
  'access-owner': 'owner',
  'access-admin': 'admin',
  'access-viewer': 'viewer',
  'access-billing': 'billing',
};

const fakeAuth = {
  authenticate: async (token: string) => {
    if (!roles[token]) throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'x');
    return { userId: token, sessionId: 's' };
  },
} as unknown as Pick<AuthService, keyof AuthService>;

const calls: string[] = [];
const fakeOrgs = {
  resolveMembership: async (userId: string, orgId: string) => {
    if (orgId !== ORG)
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Organização não encontrada.');
    return roles[userId]!;
  },
  get: async (a: { role: Role }) => (
    calls.push('get'),
    { organization: { id: ORG }, role: a.role }
  ),
  update: async () => (calls.push('update'), { id: ORG }),
  listMembers: async () => ({ items: [], nextCursor: null }),
  listAuditLogs: async () => ({ items: [], nextCursor: null }),
  close: async (_a: unknown, input: { confirmName: string }) => {
    if (input.confirmName !== 'Acme') {
      throw new AppError(
        'validation',
        ErrorCodes.ORG_CLOSE_CONFIRMATION_MISMATCH,
        'Nome não confere.',
      );
    }
    calls.push('close');
    return { organization: { id: ORG }, closedAt: 'x', purgeAfter: 'y' };
  },
  listClosedForUser: async () => [],
  reopen: async (_userId: string, orgId: string) => {
    if (orgId !== ORG)
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Organização não encontrada.');
    calls.push('reopen');
    return { organization: { id: ORG }, role: 'owner' };
  },
} as unknown as Pick<OrganizationsService, keyof OrganizationsService>;

let h: Harness;
const http = () => request(h.app.getHttpServer());
const as = (token: string) => ({
  Cookie: `__Host-adv_access=${token}; __Host-adv_csrf=c`,
  'X-CSRF-Token': 'c',
});

beforeAll(async () => {
  h = await startTestApp({ authService: fakeAuth, orgsService: fakeOrgs });
});
afterAll(async () => {
  await h.app.close();
});

describe('TenantGuard', () => {
  it('sem sessão → 401', async () => {
    await http().get(`/api/v1/orgs/${ORG}`).expect(401);
  });

  it('membro → 200 com o papel resolvido no servidor', async () => {
    const res = await http().get(`/api/v1/orgs/${ORG}`).set(as('access-viewer')).expect(200);
    expect(res.body.role).toBe('viewer');
  });

  it('organização de outro tenant → 404 (não revela existência)', async () => {
    const res = await http().get(`/api/v1/orgs/${OTHER}`).set(as('access-owner')).expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('orgId que não é UUID → 404', async () => {
    await http().get('/api/v1/orgs/nao-e-uuid').set(as('access-owner')).expect(404);
  });

  it('membro sem permissão → 403 e o serviço nem é chamado', async () => {
    calls.length = 0;
    const res = await http()
      .patch(`/api/v1/orgs/${ORG}`)
      .set(as('access-viewer'))
      .send({ name: 'Nova' })
      .expect(403);
    expect(res.body.code).toBe('ORG_FORBIDDEN');
    expect(calls).not.toContain('update');
  });

  it('billing não vê dados operacionais nem auditoria', async () => {
    await http().get(`/api/v1/orgs/${ORG}/members`).set(as('access-billing')).expect(403);
    await http().get(`/api/v1/orgs/${ORG}/audit-logs`).set(as('access-billing')).expect(403);
  });

  it('owner atualiza', async () => {
    await http()
      .patch(`/api/v1/orgs/${ORG}`)
      .set(as('access-owner'))
      .send({ name: 'Nova' })
      .expect(200);
    expect(calls).toContain('update');
  });

  it('paginação valida o limite', async () => {
    await http().get(`/api/v1/orgs/${ORG}/members?limit=1000`).set(as('access-owner')).expect(400);
  });
});

describe('encerramento de organização (E01-23)', () => {
  it('só owner encerra: admin → 403 e o serviço nem é chamado', async () => {
    await http()
      .post(`/api/v1/orgs/${ORG}/close`)
      .set(as('access-admin'))
      .send({ confirmName: 'Acme' })
      .expect(403);
    expect(calls).not.toContain('close');
  });

  it('sem CSRF → 403', async () => {
    await http()
      .post(`/api/v1/orgs/${ORG}/close`)
      .set('Cookie', '__Host-adv_access=access-owner; __Host-adv_csrf=c')
      .send({ confirmName: 'Acme' })
      .expect(403);
  });

  it('nome que não confere → 400 ORG_CLOSE_CONFIRMATION_MISMATCH', async () => {
    const res = await http()
      .post(`/api/v1/orgs/${ORG}/close`)
      .set(as('access-owner'))
      .send({ confirmName: 'Outra' })
      .expect(400);
    expect(res.body.code).toBe('ORG_CLOSE_CONFIRMATION_MISMATCH');
  });

  it('owner encerra → 200 com o prazo do expurgo', async () => {
    const res = await http()
      .post(`/api/v1/orgs/${ORG}/close`)
      .set(as('access-owner'))
      .send({ confirmName: 'Acme' })
      .expect(200);
    expect(res.body.purgeAfter).toBe('y');
    expect(calls).toContain('close');
  });

  it('lista e reabre pelas rotas de organizações encerradas', async () => {
    await http().get('/api/v1/closed-orgs').expect(401);
    const list = await http().get('/api/v1/closed-orgs').set(as('access-owner')).expect(200);
    expect(list.body).toEqual({ items: [] });
    await http().post(`/api/v1/closed-orgs/${OTHER}/reopen`).set(as('access-owner')).expect(404);
    await http().post(`/api/v1/closed-orgs/${ORG}/reopen`).set(as('access-owner')).expect(200);
    expect(calls).toContain('reopen');
  });
});
