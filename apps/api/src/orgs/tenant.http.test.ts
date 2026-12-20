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
} as unknown as Pick<OrganizationsService, keyof OrganizationsService>;

let h: Harness;
const http = () => request(h.app.getHttpServer());
const as = (token: string) => ({ Cookie: `adv_access=${token}; adv_csrf=c`, 'X-CSRF-Token': 'c' });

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
