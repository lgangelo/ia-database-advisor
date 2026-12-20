/**
 * S1-16 — Suíte de isolamento multi-tenant, ponta a ponta: HTTP real + PostgreSQL real
 * (papel advisor_app, sem BYPASSRLS). Duas organizações, todos os endpoints de organização,
 * todos os papéis. Nenhum acesso cruzado pode passar.
 */
import type { EmailJob } from '@advisor/contracts';
import { runMigrations } from '@advisor/database';
import { resetSchema, testPools } from '@advisor/database/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp, unlimitedRateLimitStore } from './test/harness';

const { migrator, app: appPool } = testPools();
const sent: EmailJob[] = [];
let h: Harness;
const http = () => request(h.app.getHttpServer());

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
}
const headers = (s: Session) => ({ Cookie: s.cookie, 'X-CSRF-Token': s.csrf });
const lastLink = (key: 'verificationUrl' | 'invitationUrl') =>
  new URL(sent.findLast((j) => j.data[key])!.data[key]!).searchParams.get('token')!;

async function signUp(email: string, name: string): Promise<Session> {
  await http()
    .post('/api/v1/auth/register')
    .send({ email, password: 'senha-muito-segura', name })
    .expect(202);
  await http()
    .post('/api/v1/auth/verify-email')
    .send({ token: lastLink('verificationUrl') })
    .expect(204);
  const res = await http()
    .post('/api/v1/auth/login')
    .send({ email, password: 'senha-muito-segura' })
    .expect(200);
  const raw = res.headers['set-cookie'] as unknown as string[];
  const pick = (n: string) => raw.find((c) => c.startsWith(`${n}=`))!.split(';')[0]!;
  const csrf = pick('adv_csrf').split('=')[1]!;
  return {
    cookie: [pick('adv_access'), pick('adv_csrf')].join('; '),
    csrf,
    userId: res.body.user.id,
  };
}

async function createOrg(s: Session, name: string): Promise<string> {
  const res = await http().post('/api/v1/orgs').set(headers(s)).send({ name }).expect(201);
  expect(res.body.role).toBe('owner');
  return res.body.organization.id;
}

async function invite(owner: Session, orgId: string, email: string, role: string, member: Session) {
  await http()
    .post(`/api/v1/orgs/${orgId}/invitations`)
    .set(headers(owner))
    .send({ email, role })
    .expect(201);
  await http()
    .post('/api/v1/invitations/accept')
    .set(headers(member))
    .send({ token: lastLink('invitationUrl') })
    .expect(200);
}

let ownerA: Session,
  adminA: Session,
  memberA: Session,
  viewerA: Session,
  billingA: Session,
  ownerB: Session;
let orgA: string, orgB: string;

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  h = await startTestApp({
    pool: appPool,
    rateLimitStore: unlimitedRateLimitStore,
    emailOutbox: { enqueue: async (j) => void sent.push(j) },
  });

  ownerA = await signUp('owner-a@exemplo.test', 'Owner A');
  ownerB = await signUp('owner-b@exemplo.test', 'Owner B');
  adminA = await signUp('admin-a@exemplo.test', 'Admin A');
  memberA = await signUp('member-a@exemplo.test', 'Member A');
  viewerA = await signUp('viewer-a@exemplo.test', 'Viewer A');
  billingA = await signUp('billing-a@exemplo.test', 'Billing A');
  orgA = await createOrg(ownerA, 'Acme Indústria');
  orgB = await createOrg(ownerB, 'Beta Serviços');
  await invite(ownerA, orgA, 'admin-a@exemplo.test', 'admin', adminA);
  await invite(ownerA, orgA, 'member-a@exemplo.test', 'member', memberA);
  await invite(ownerA, orgA, 'viewer-a@exemplo.test', 'viewer', viewerA);
  await invite(ownerA, orgA, 'billing-a@exemplo.test', 'billing', billingA);
}, 60_000);

afterAll(async () => {
  await h?.app.close();
  await appPool.end();
  await migrator.end();
});

describe('isolamento entre organizações', () => {
  // Todos os endpoints de organização. O corpo é válido para não ser barrado pela validação.
  const endpoints = (orgId: string): [string, string, object?][] => [
    ['get', `/api/v1/orgs/${orgId}`],
    ['patch', `/api/v1/orgs/${orgId}`, { name: 'Invadida' }],
    ['get', `/api/v1/orgs/${orgId}/members`],
    [
      'patch',
      `/api/v1/orgs/${orgId}/members/0193f6c2-0000-7000-8000-000000000001`,
      { role: 'viewer' },
    ],
    ['delete', `/api/v1/orgs/${orgId}/members/0193f6c2-0000-7000-8000-000000000001`],
    ['get', `/api/v1/orgs/${orgId}/invitations`],
    ['post', `/api/v1/orgs/${orgId}/invitations`, { email: 'x@exemplo.test', role: 'admin' }],
    ['delete', `/api/v1/orgs/${orgId}/invitations/0193f6c2-0000-7000-8000-000000000001`],
    ['get', `/api/v1/orgs/${orgId}/audit-logs`],
  ];

  it('nenhum papel da org A acessa nada da org B (sempre 404)', async () => {
    for (const s of [ownerA, adminA, memberA, viewerA, billingA]) {
      for (const [method, path, body] of endpoints(orgB)) {
        const req = (http() as unknown as Record<string, (p: string) => request.Test>)[method]!(
          path,
        ).set(headers(s));
        const res = await (body ? req.send(body) : req);
        expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
      }
    }
  });

  it('owner de B não acessa A', async () => {
    for (const [method, path, body] of endpoints(orgA)) {
      const req = (http() as unknown as Record<string, (p: string) => request.Test>)[method]!(
        path,
      ).set(headers(ownerB));
      const res = await (body ? req.send(body) : req);
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
    }
  });

  it('listagens só trazem a própria organização', async () => {
    const a = await http().get('/api/v1/orgs').set(headers(ownerA)).expect(200);
    expect(a.body.items.map((i: { organization: { id: string } }) => i.organization.id)).toEqual([
      orgA,
    ]);
    const me = await http().get('/api/v1/me').set(headers(ownerB)).expect(200);
    expect(
      me.body.memberships.map((m: { organization: { id: string } }) => m.organization.id),
    ).toEqual([orgB]);
  });

  it('membro de B não aparece nos membros de A e vice-versa', async () => {
    const res = await http().get(`/api/v1/orgs/${orgA}/members`).set(headers(viewerA)).expect(200);
    const emails = res.body.items.map((m: { user: { email: string } }) => m.user.email).sort();
    expect(emails).toEqual(
      ['admin-a', 'billing-a', 'member-a', 'owner-a', 'viewer-a'].map((e) => `${e}@exemplo.test`),
    );
  });

  it('auditoria de A não contém eventos de B', async () => {
    const res = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs?limit=100`)
      .set(headers(ownerA))
      .expect(200);
    const targets = res.body.items.map((e: { targetId: string }) => e.targetId);
    expect(targets).not.toContain(orgB);
    expect(res.body.items.map((e: { action: string }) => e.action)).toContain(
      'organization.created',
    );
  });
});

describe('papéis dentro da organização (RBAC)', () => {
  it('viewer e billing não alteram a organização; admin altera', async () => {
    await http()
      .patch(`/api/v1/orgs/${orgA}`)
      .set(headers(viewerA))
      .send({ name: 'X Y' })
      .expect(403);
    await http()
      .patch(`/api/v1/orgs/${orgA}`)
      .set(headers(billingA))
      .send({ name: 'X Y' })
      .expect(403);
    await http()
      .patch(`/api/v1/orgs/${orgA}`)
      .set(headers(adminA))
      .send({ name: 'Acme S.A.' })
      .expect(200);
  });

  it('member não convida; admin convida mas não promove a owner', async () => {
    await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(memberA))
      .send({ email: 'novo@exemplo.test', role: 'viewer' })
      .expect(403);
    const members = await http()
      .get(`/api/v1/orgs/${orgA}/members`)
      .set(headers(adminA))
      .expect(200);
    const viewer = members.body.items.find((m: { role: string }) => m.role === 'viewer');
    await http()
      .patch(`/api/v1/orgs/${orgA}/members/${viewer.membershipId}`)
      .set(headers(adminA))
      .send({ role: 'owner' })
      .expect(403);
  });

  it('admin não remove owner; o último owner não pode sair', async () => {
    const members = await http()
      .get(`/api/v1/orgs/${orgA}/members`)
      .set(headers(ownerA))
      .expect(200);
    const owner = members.body.items.find((m: { role: string }) => m.role === 'owner');
    await http()
      .delete(`/api/v1/orgs/${orgA}/members/${owner.membershipId}`)
      .set(headers(adminA))
      .expect(403);
    const res = await http()
      .patch(`/api/v1/orgs/${orgA}/members/${owner.membershipId}`)
      .set(headers(ownerA))
      .send({ role: 'admin' })
      .expect(409);
    expect(res.body.code).toBe('ORG_LAST_OWNER');
  });

  it('membro removido perde o acesso imediatamente (404)', async () => {
    const members = await http()
      .get(`/api/v1/orgs/${orgA}/members`)
      .set(headers(ownerA))
      .expect(200);
    const billing = members.body.items.find((m: { role: string }) => m.role === 'billing');
    await http()
      .delete(`/api/v1/orgs/${orgA}/members/${billing.membershipId}`)
      .set(headers(adminA))
      .expect(204);
    await http().get(`/api/v1/orgs/${orgA}/members`).set(headers(billingA)).expect(404);
  });
});

describe('convites', () => {
  it('convite de A não pode ser aceito por outro e-mail', async () => {
    await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .send({ email: 'convidado@exemplo.test', role: 'member' })
      .expect(201);
    const token = lastLink('invitationUrl');
    const res = await http()
      .post('/api/v1/invitations/accept')
      .set(headers(ownerB))
      .send({ token })
      .expect(403);
    expect(res.body.code).toBe('INVITATION_EMAIL_MISMATCH');
    // E continua pendente para o dono certo.
    const pending = await http()
      .get(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .expect(200);
    expect(pending.body.items.map((i: { email: string }) => i.email)).toContain(
      'convidado@exemplo.test',
    );
  });

  it('token inválido e convite duplicado', async () => {
    const bad = await http()
      .post('/api/v1/invitations/accept')
      .set(headers(ownerB))
      .send({ token: 'x'.repeat(43) })
      .expect(400);
    expect(bad.body.code).toBe('INVITATION_INVALID');
    const dup = await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .send({ email: 'convidado@exemplo.test', role: 'viewer' })
      .expect(409);
    expect(dup.body.code).toBe('INVITATION_ALREADY_PENDING');
  });

  it('convite revogado não pode ser aceito', async () => {
    await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .send({ email: 'owner-b@exemplo.test', role: 'viewer' })
      .expect(201);
    const token = lastLink('invitationUrl');
    const list = await http()
      .get(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .expect(200);
    const inv = list.body.items.find((i: { email: string }) => i.email === 'owner-b@exemplo.test');
    await http()
      .delete(`/api/v1/orgs/${orgA}/invitations/${inv.id}`)
      .set(headers(ownerA))
      .expect(204);
    await http()
      .post('/api/v1/invitations/accept')
      .set(headers(ownerB))
      .send({ token })
      .expect(400);
  });
});

describe('criação de organização', () => {
  it('slug informado em uso → 409; slug gerado resolve colisão', async () => {
    const taken = await http()
      .post('/api/v1/orgs')
      .set(headers(ownerB))
      .send({ name: 'Outra', slug: 'acme-industria' });
    expect(taken.status).toBe(409);
    const auto = await http()
      .post('/api/v1/orgs')
      .set(headers(ownerB))
      .send({ name: 'Acme Indústria' })
      .expect(201);
    expect(auto.body.organization.slug).toMatch(/^acme-industria-[0-9a-f]{4}$/);
  });
});
