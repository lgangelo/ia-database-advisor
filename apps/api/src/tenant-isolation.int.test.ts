/**
 * S1-16 — Suíte de isolamento multi-tenant, ponta a ponta: HTTP real + PostgreSQL real
 * (papel advisor_app, sem BYPASSRLS). Duas organizações, todos os endpoints de organização,
 * todos os papéis. Nenhum acesso cruzado pode passar.
 */
import { type EmailJob, monthlySummarySchema } from '@advisor/contracts';
import { FixedClock, newId } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import { MemoryMetricsReader } from '@advisor/telemetry';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp, unlimitedRateLimitStore } from './test/harness';

const { migrator, app: appPool } = testPools();
const plans = watchPlans(appPool);
const sent: EmailJob[] = [];
/** Séries do dashboard (E10-03): preenchidas pelo teste, filtradas pelo seletor como no VM. */
const metricsReader = new MemoryMetricsReader();
let h: Harness;
const http = () => request(h.app.getHttpServer());

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
}
const headers = (s: Session) => ({ Cookie: s.cookie, 'X-CSRF-Token': s.csrf });
const lastLink = (key: 'verificationUrl' | 'invitationUrl') =>
  new URLSearchParams(new URL(sent.findLast((j) => j.data[key])!.data[key]!).hash.slice(1)).get(
    'token',
  )!;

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
  const csrf = pick('__Host-adv_csrf').split('=')[1]!;
  return {
    cookie: [pick('__Host-adv_access'), pick('__Host-adv_csrf')].join('; '),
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
    pool: plans.pool,
    // Hora real: os prazos que o serviço calcula (encerramento, expurgo) precisam bater com o
    // now() do PostgreSQL, que a função de expurgo usa.
    clock: new FixedClock(new Date()),
    rateLimitStore: unlimitedRateLimitStore,
    emailOutbox: { enqueue: async (j) => void sent.push(j) },
    metricsReader,
    // Só diz que o e-mail existe (resumo mensal): nada é enviado, a fila é a de teste.
    env: { SMTP_HOST: 'smtp.exemplo.test' },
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
  const maintenanceBody = {
    name: 'Troca de disco',
    target: { type: 'server', id: '0193f6c2-0000-7000-8000-000000000001' },
    schedule: {
      kind: 'weekly',
      timezone: 'America/Sao_Paulo',
      weekdays: [0],
      startTime: '22:00',
      endTime: '02:00',
    },
  };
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
    // Sprint 3 — servidores e agentes.
    ['get', `/api/v1/orgs/${orgId}/agents`],
    ['post', `/api/v1/orgs/${orgId}/agents`, { name: 'Invasor', os: 'linux' }],
    ['get', `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001`],
    ['post', `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001/enrollments`],
    ['post', `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001/revoke`],
    ['get', `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001/instances`],
    [
      'post',
      `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001/instances`,
      { name: 'Banco', engine: 'sqlserver', environment: 'production' },
    ],
    // Sprint 6 — achados de diagnóstico.
    ['get', `/api/v1/orgs/${orgId}/findings`],
    ['get', `/api/v1/orgs/${orgId}/findings/counts`],
    ['get', `/api/v1/orgs/${orgId}/findings/0193f6c2-0000-7000-8000-000000000001`],
    [
      'post',
      `/api/v1/orgs/${orgId}/findings/0193f6c2-0000-7000-8000-000000000001/status`,
      { status: 'ACKNOWLEDGED' },
    ],
    // E10-03 — bancos e dashboard.
    ['get', `/api/v1/orgs/${orgId}/instances`],
    ['get', `/api/v1/orgs/${orgId}/onboarding`],
    ['get', `/api/v1/orgs/${orgId}/dashboard`],
    ['get', `/api/v1/orgs/${orgId}/management?period=7d`],
    // E10-09: o link com filtros não abre para quem não é membro.
    [
      'get',
      `/api/v1/orgs/${orgId}/dashboard?range=24h&environment=production&instanceId=0193f6c2-0000-7000-8000-000000000001`,
    ],
    ['get', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001`],
    ['get', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001/dashboard`],
    ['get', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001/report`],
    // E10-11 — últimas coletas e histórico de uma série.
    ['get', `/api/v1/orgs/${orgId}/latest-data?targetId=0193f6c2-0000-7000-8000-000000000001`],
    [
      'get',
      `/api/v1/orgs/${orgId}/latest-data/history?targetId=0193f6c2-0000-7000-8000-000000000001&metric=db_up`,
    ],
    ['get', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001/blocking`],
    // D-25 — texto das consultas: situação e desligar.
    ['get', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001/query-texts`],
    ['delete', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001/query-texts`],
    // E09-25 (T-121) — métricas do servidor do agente.
    ['get', `/api/v1/orgs/${orgId}/agents/0193f6c2-0000-7000-8000-000000000001/host-dashboard`],
    // Gestão de bancos: editar e remover.
    [
      'patch',
      `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001`,
      { name: 'Outro' },
    ],
    ['delete', `/api/v1/orgs/${orgId}/instances/0193f6c2-0000-7000-8000-000000000001`],
    // Avisos de problema (E14).
    ['get', `/api/v1/orgs/${orgId}/alerts`],
    ['post', `/api/v1/orgs/${orgId}/alerts`, { channel: 'telegram', name: 'Invasor' }],
    [
      'patch',
      `/api/v1/orgs/${orgId}/alerts/0193f6c2-0000-7000-8000-000000000001`,
      { enabled: false },
    ],
    ['delete', `/api/v1/orgs/${orgId}/alerts/0193f6c2-0000-7000-8000-000000000001`],
    ['post', `/api/v1/orgs/${orgId}/alerts/0193f6c2-0000-7000-8000-000000000001/link`],
    ['post', `/api/v1/orgs/${orgId}/alerts/0193f6c2-0000-7000-8000-000000000001/test`],
    // E10-28 — janelas de manutenção.
    ['get', `/api/v1/orgs/${orgId}/maintenance-windows`],
    ['post', `/api/v1/orgs/${orgId}/maintenance-windows`, maintenanceBody],
    [
      'patch',
      `/api/v1/orgs/${orgId}/maintenance-windows/0193f6c2-0000-7000-8000-000000000001`,
      maintenanceBody,
    ],
    ['delete', `/api/v1/orgs/${orgId}/maintenance-windows/0193f6c2-0000-7000-8000-000000000001`],
    // Painéis personalizáveis (E10-08).
    ['get', `/api/v1/orgs/${orgId}/panels`],
    ['post', `/api/v1/orgs/${orgId}/panels`, { name: 'Invasor' }],
    ['get', `/api/v1/orgs/${orgId}/panels/0193f6c2-0000-7000-8000-000000000001`],
    [
      'patch',
      `/api/v1/orgs/${orgId}/panels/0193f6c2-0000-7000-8000-000000000001`,
      { revision: 1, name: 'x' },
    ],
    ['delete', `/api/v1/orgs/${orgId}/panels/0193f6c2-0000-7000-8000-000000000001`],
    // Resumo mensal (E10-33).
    ['get', `/api/v1/orgs/${orgId}/monthly-summary`],
    ['get', `/api/v1/orgs/${orgId}/monthly-summary/2020-01`],
    ['patch', `/api/v1/orgs/${orgId}/monthly-summary/email`, { enabled: true }],
    // Assinatura e faturas (E03 a E07).
    ['get', `/api/v1/orgs/${orgId}/billing/access`],
    ['get', `/api/v1/orgs/${orgId}/billing/entitlements`],
    ['get', `/api/v1/orgs/${orgId}/billing/overview`],
    ['get', `/api/v1/orgs/${orgId}/billing/plans`],
    ['get', `/api/v1/orgs/${orgId}/billing/invoices`],
    [
      'post',
      `/api/v1/orgs/${orgId}/billing/checkout`,
      { priceId: '0193f6c2-0000-7000-8000-000000000001' },
    ],
    ['get', `/api/v1/orgs/${orgId}/billing/checkout/0193f6c2-0000-7000-8000-000000000001`],
    ['post', `/api/v1/orgs/${orgId}/billing/checkout/0193f6c2-0000-7000-8000-000000000001/cancel`],
    [
      'post',
      `/api/v1/orgs/${orgId}/billing/checkout/0193f6c2-0000-7000-8000-000000000001/simulate`,
      { outcome: 'confirmed' },
    ],
    ['post', `/api/v1/orgs/${orgId}/billing/subscription/cancel`, { when: 'now' }],
    ['post', `/api/v1/orgs/${orgId}/billing/subscription/reactivate`],
    ['post', `/api/v1/orgs/${orgId}/billing/subscription/change-plan`, { priceId: null }],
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

  it('quem tem o link vê o convite sem sessão; aceito ou inventado não mostra nada', async () => {
    const preview = (token: string) => http().post('/api/v1/invitations/preview').send({ token });
    await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .send({ email: 'previa-a@exemplo.test', role: 'viewer' })
      .expect(201);
    const token = lastLink('invitationUrl');
    const ok = await preview(token).expect(200);
    expect(Object.keys(ok.body).sort()).toEqual([
      'email',
      'expiresAt',
      'inviterName',
      'organizationName',
      'role',
    ]);
    expect(ok.body).toMatchObject({ email: 'previa-a@exemplo.test', role: 'viewer' });
    expect(ok.body.inviterName).toBeTruthy();
    const bad = await preview('x'.repeat(43)).expect(400);
    expect(bad.body.code).toBe('INVITATION_INVALID');
    const guest = await signUp('previa-a@exemplo.test', 'Prévia A');
    await http().post('/api/v1/invitations/accept').set(headers(guest)).send({ token }).expect(200);
    await preview(token).expect(400);
  });

  it('convite de quem foi removido deixa de valer', async () => {
    const inviter = await signUp('convidador-a@exemplo.test', 'Convidador A');
    await invite(ownerA, orgA, 'convidador-a@exemplo.test', 'admin', inviter);
    await http()
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(inviter))
      .send({ email: 'porta-aberta@exemplo.test', role: 'viewer' })
      .expect(201);
    const list = await http().get(`/api/v1/orgs/${orgA}/members`).set(headers(ownerA)).expect(200);
    const row = list.body.items.find(
      (m: { user: { email: string } }) => m.user.email === 'convidador-a@exemplo.test',
    );
    await http()
      .delete(`/api/v1/orgs/${orgA}/members/${row.membershipId}`)
      .set(headers(ownerA))
      .expect(204);
    const pending = await http()
      .get(`/api/v1/orgs/${orgA}/invitations`)
      .set(headers(ownerA))
      .expect(200);
    expect(pending.body.items.map((i: { email: string }) => i.email)).not.toContain(
      'porta-aberta@exemplo.test',
    );
  });

  it('membro removido perde o acesso imediatamente (404)', async () => {
    // Usuário só deste teste: os de papel fixo (billingA…) continuam membros para os seguintes.
    const leaving = await signUp('de-saida-a@exemplo.test', 'De Saída A');
    await invite(ownerA, orgA, 'de-saida-a@exemplo.test', 'viewer', leaving);
    await http().get(`/api/v1/orgs/${orgA}/members`).set(headers(leaving)).expect(200);
    const members = await http()
      .get(`/api/v1/orgs/${orgA}/members`)
      .set(headers(ownerA))
      .expect(200);
    const row = members.body.items.find(
      (m: { user: { email: string } }) => m.user.email === 'de-saida-a@exemplo.test',
    );
    await http()
      .delete(`/api/v1/orgs/${orgA}/members/${row.membershipId}`)
      .set(headers(adminA))
      .expect(204);
    await http().get(`/api/v1/orgs/${orgA}/members`).set(headers(leaving)).expect(404);
  });
});

async function seedFinding(orgId: string, userId: string): Promise<string> {
  const agentId = newId();
  const instanceId = newId();
  const findingId = newId();
  await withTenant(appPool, { orgId, userId }, async ({ client }) => {
    await client.query(
      `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
       VALUES ($1, $2, $3, 'linux', $4, now())`,
      // Nome único por chamada: agents_unique_name vale por organização.
      [agentId, orgId, `Servidor ${agentId}`, userId],
    );
    await client.query(
      `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
       VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
      // Nome único por chamada: database_instances_unique_name vale por organização.
      [instanceId, orgId, agentId, `Banco ERP ${instanceId}`, userId],
    );
    await client.query(
      `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
         rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
         recommendation, params, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, 'DB-001', 1, 4, $4, 'instance', 'CRITICAL', 'disponibilidade', 'NEW',
         'Banco fora do ar', 'db_up = 0', 'Verifique o serviço', '{}', now(), now())`,
      [findingId, orgId, instanceId, `DB-001:${instanceId}:instance`],
    );
    await client.query(
      `INSERT INTO finding_evidences (id, organization_id, finding_id, role, window_start,
         window_end, ref, kind, description)
       VALUES ($1, $2, $3, 'detected', now() - interval '15 minutes', now(), 'E1', 'series',
         'db_up = 0 nas últimas amostras')`,
      [newId(), orgId, findingId],
    );
  });
  return findingId;
}

describe('achados de diagnóstico (Sprint 6)', () => {
  /** Agente, banco e um achado DB-001 gravados direto (o worker é quem grava em produção). */
  it('qualquer papel com leitura lista e detalha; billing não; contagem real', async () => {
    const findingId = await seedFinding(orgA, ownerA.userId);
    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const list = await http().get(`/api/v1/orgs/${orgA}/findings`).set(headers(s)).expect(200);
      expect(list.body.items.map((f: { id: string }) => f.id)).toContain(findingId);
    }
    const denied = await http()
      .get(`/api/v1/orgs/${orgA}/findings`)
      .set(headers(billingA))
      .expect(403);
    expect(denied.body.code).toBe('ORG_FORBIDDEN');
    const detail = await http()
      .get(`/api/v1/orgs/${orgA}/findings/${findingId}`)
      .set(headers(viewerA))
      .expect(200);
    expect(detail.body.instanceName).toMatch(/^Banco ERP /);
    expect(detail.body.evidence[0]).toMatchObject({ ref: 'E1', role: 'detected' });
    const counts = await http()
      .get(`/api/v1/orgs/${orgA}/findings/counts`)
      .set(headers(memberA))
      .expect(200);
    expect(counts.body.open).toBeGreaterThanOrEqual(1);
    // B não vê o achado de A nem pela contagem.
    const countsB = await http()
      .get(`/api/v1/orgs/${orgB}/findings/counts`)
      .set(headers(ownerB))
      .expect(200);
    expect(countsB.body.open).toBe(0);
    await http().get(`/api/v1/orgs/${orgB}/findings/${findingId}`).set(headers(ownerB)).expect(404);
  });

  it('laudo técnico (T-114): papéis com leitura geram, billing não; auditado; achado com evidência', async () => {
    const findingId = await seedFinding(orgA, ownerA.userId);
    const rows = await withTenant(appPool, { orgId: orgA }, async ({ client }) => {
      const r = await client.query<{ instance_id: string }>(
        'SELECT instance_id FROM findings WHERE id = $1',
        [findingId],
      );
      return r.rows[0]!.instance_id;
    });
    const url = `/api/v1/orgs/${orgA}/instances/${rows}/report?range=24h`;
    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const res = await http().get(url).set(headers(s)).expect(200);
      expect(res.body.reportVersion).toBe(1);
      expect(res.body.findings.open.map((f: { id: string }) => f.id)).toContain(findingId);
    }
    const r = await http().get(url).set(headers(viewerA)).expect(200);
    const f = r.body.findings.open.find((x: { id: string }) => x.id === findingId);
    expect(f.evidence[0]).toMatchObject({
      ref: 'E1',
      description: 'db_up = 0 nas últimas amostras',
    });
    expect(f.evidence[0]).not.toHaveProperty('points');
    // Sem telemetria no período: o laudo não conclui nada sobre a saúde.
    expect(r.body.coverage.level).toBe('none');
    expect(r.body.summary.conclusive).toBe(false);

    const denied = await http().get(url).set(headers(billingA)).expect(403);
    expect(denied.body.code).toBe('ORG_FORBIDDEN');
    await http()
      .get(`/api/v1/orgs/${orgA}/instances/${rows}/report?range=1h`)
      .set(headers(ownerA))
      .expect(400);

    const audit = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs?limit=100`)
      .set(headers(ownerA))
      .expect(200);
    const generated = audit.body.items.filter(
      (e: { action: string; targetId: string }) =>
        e.action === 'report.generated' && e.targetId === rows,
    );
    expect(generated.length).toBeGreaterThanOrEqual(5);
  });

  it('viewer não muda status; member reconhece; RESOLVED manual é recusado; filtro inválido 400', async () => {
    const findingId = await seedFinding(orgA, ownerA.userId);
    const url = `/api/v1/orgs/${orgA}/findings/${findingId}/status`;
    await http().post(url).set(headers(viewerA)).send({ status: 'ACKNOWLEDGED' }).expect(403);
    const ok = await http()
      .post(url)
      .set(headers(memberA))
      .send({ status: 'ACKNOWLEDGED' })
      .expect(200);
    expect(ok.body.status).toBe('ACKNOWLEDGED');
    // O detalhe diz quem assumiu, pelo nome do membro.
    const detail = await http()
      .get(`/api/v1/orgs/${orgA}/findings/${findingId}`)
      .set(headers(viewerA))
      .expect(200);
    expect(typeof detail.body.statusChangedBy).toBe('string');
    // RESOLVED não faz parte do corpo aceito (só automático, T-59): o schema recusa.
    const resolved = await http()
      .post(url)
      .set(headers(adminA))
      .send({ status: 'RESOLVED' })
      .expect(400);
    expect(resolved.body.code).toBe('VALIDATION_FAILED');
    // Repetir a mesma situação é idempotente (200, sem nova auditoria).
    const again = await http()
      .post(url)
      .set(headers(adminA))
      .send({ status: 'ACKNOWLEDGED' })
      .expect(200);
    expect(again.body.status).toBe('ACKNOWLEDGED');
    await http()
      .get(`/api/v1/orgs/${orgA}/findings?severity=GRAVE`)
      .set(headers(ownerA))
      .expect(400);
    const audit = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs`)
      .set(headers(ownerA))
      .expect(200);
    expect(JSON.stringify(audit.body)).toContain('finding.status_changed');
  });
});

describe('métricas do servidor (E09-25, T-121)', () => {
  async function seedAgent(orgId: string, userId: string): Promise<string> {
    const agentId = newId();
    await withTenant(appPool, { orgId, userId }, async ({ client }) => {
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, $3, 'linux', $4, now())`,
        [agentId, orgId, `Servidor host ${agentId}`, userId],
      );
    });
    return agentId;
  }
  const hostSample = (org: string, agent: string, name: string, value: number) => ({
    metric: { __name__: name, organization_id: org, agent_id: agent, collector: 'host.cpu' },
    timestamps: [Date.now() - 60_000],
    values: [value],
  });

  it('cada organização vê só os servidores dos próprios agentes', async () => {
    const agA = await seedAgent(orgA, ownerA.userId);
    const agB = await seedAgent(orgB, ownerB.userId);
    metricsReader.lines.push(
      hostSample(orgA, agA, 'host_cpu_usage_ratio', 0.25),
      hostSample(orgB, agB, 'host_cpu_usage_ratio', 0.99),
    );
    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const d = await http()
        .get(`/api/v1/orgs/${orgA}/agents/${agA}/host-dashboard?range=1h`)
        .set(headers(s))
        .expect(200);
      expect(d.body.agent.id).toBe(agA);
      expect(d.body.status).toBe('ok');
      expect(d.body.stats.cpuUsage.current).toBe(0.25);
    }
    // Agente de B pelo caminho da organização A: 404, e nenhuma leitura com o escopo de B.
    await http()
      .get(`/api/v1/orgs/${orgA}/agents/${agB}/host-dashboard`)
      .set(headers(ownerA))
      .expect(404);
    expect(
      metricsReader.selectors.some((x) => x.includes(`agent_id="${agB}"`) && x.includes(orgA)),
    ).toBe(false);
    await http()
      .get(`/api/v1/orgs/${orgA}/agents/${agA}/host-dashboard?range=99d`)
      .set(headers(ownerA))
      .expect(400);
  });
});

describe('dashboard por banco (E10-03)', () => {
  /** Agente e banco gravados direto, como o cadastro faria. */
  async function seedInstance(orgId: string, userId: string): Promise<string> {
    const agentId = newId();
    const instanceId = newId();
    await withTenant(appPool, { orgId, userId }, async ({ client }) => {
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, $3, 'linux', $4, now())`,
        [agentId, orgId, `Servidor ${agentId}`, userId],
      );
      await client.query(
        `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
         VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
        [instanceId, orgId, agentId, `Banco Painel ${instanceId}`, userId],
      );
    });
    return instanceId;
  }

  const sample = (org: string, inst: string, name: string, value: number) => ({
    metric: { __name__: name, organization_id: org, agent_id: 'x', instance_id: inst },
    timestamps: [Date.now() - 60_000],
    values: [value],
  });

  it('cada organização vê só os próprios bancos e o próprio dashboard', async () => {
    const instA = await seedInstance(orgA, ownerA.userId);
    const instB = await seedInstance(orgB, ownerB.userId);
    metricsReader.lines.push(
      sample(orgA, instA, 'db_active_sessions', 7),
      sample(orgB, instB, 'db_active_sessions', 99),
    );

    const listA = await http()
      .get(`/api/v1/orgs/${orgA}/instances`)
      .set(headers(viewerA))
      .expect(200);
    const idsA = listA.body.items.map((i: { id: string }) => i.id);
    expect(idsA).toContain(instA);
    expect(idsA).not.toContain(instB);

    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const d = await http()
        .get(`/api/v1/orgs/${orgA}/instances/${instA}/dashboard?range=1h`)
        .set(headers(s))
        .expect(200);
      expect(d.body.instance.id).toBe(instA);
      expect(d.body.hasData).toBe(true);
      expect(d.body.stats.activeSessions.current).toBe(7);
    }
    // Banco de B pelo caminho da organização A (membro de A): 404, nunca os dados de B.
    await http()
      .get(`/api/v1/orgs/${orgA}/instances/${instB}/dashboard`)
      .set(headers(ownerA))
      .expect(404);
    await http().get(`/api/v1/orgs/${orgA}/instances/${instB}`).set(headers(ownerA)).expect(404);
    // Nenhuma consulta ao VictoriaMetrics saiu com o escopo de B pela organização A.
    expect(
      metricsReader.selectors.some((x) =>
        x.includes(`organization_id="${orgA}",instance_id="${instB}"`),
      ),
    ).toBe(false);
    // Intervalo fora da lista → 400.
    await http()
      .get(`/api/v1/orgs/${orgA}/instances/${instA}/dashboard?range=99d`)
      .set(headers(ownerA))
      .expect(400);
  });

  it('painel de gestão (T-132): só bancos, achados e métricas da própria organização', async () => {
    const [findingA, findingB] = [
      await seedFinding(orgA, ownerA.userId),
      await seedFinding(orgB, ownerB.userId),
    ];
    const instB = await seedInstance(orgB, ownerB.userId);
    const before = metricsReader.selectors.length;
    const read = async (org: string, s: typeof ownerA) =>
      (await http().get(`/api/v1/orgs/${org}/management`).set(headers(s)).expect(200)).body;
    for (const s of [ownerA, viewerA]) {
      const m = await read(orgA, s);
      const urgent = m.urgent.map((f: { id: string }) => f.id);
      expect(urgent).toContain(findingA);
      expect(urgent).not.toContain(findingB);
      expect(m.systems.map((x: { id: string }) => x.id)).not.toContain(instB);
    }
    for (const x of metricsReader.selectors.slice(before)) {
      expect(x).toContain(`organization_id="${orgA}"`);
    }
    // A leitura guardada de A não serve a B.
    const b = await read(orgB, ownerB);
    expect(b.urgent.map((f: { id: string }) => f.id)).not.toContain(findingA);
    // Banco de B no filtro de A: lista vazia, nunca os dados de B.
    const other = await http()
      .get(`/api/v1/orgs/${orgA}/management?instanceId=${instB}`)
      .set(headers(ownerA))
      .expect(200);
    expect(other.body.systems).toEqual([]);
    await http().get(`/api/v1/orgs/${orgA}/management?period=15m`).set(headers(ownerA)).expect(400);
  });

  it('painel global (E10-04): só os bancos e achados da própria organização', async () => {
    const instA = await seedInstance(orgA, ownerA.userId);
    const instB = await seedInstance(orgB, ownerB.userId);
    metricsReader.lines.push(
      sample(orgA, instA, 'db_up', 1),
      sample(orgA, instA, 'db_active_sessions', 5),
      sample(orgB, instB, 'db_up', 0),
    );
    const before = metricsReader.selectors.length;
    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const g = await http().get(`/api/v1/orgs/${orgA}/dashboard`).set(headers(s)).expect(200);
      const ids = g.body.instances.map((r: { instance: { id: string } }) => r.instance.id);
      expect(ids).toContain(instA);
      expect(ids).not.toContain(instB);
      const a = g.body.instances.find((r: { instance: { id: string } }) => r.instance.id === instA);
      expect(a.health).toBe('up');
      expect(a.stats.activeSessions.current).toBe(5);
    }
    // Toda consulta do painel global de A levou o escopo de A.
    for (const x of metricsReader.selectors.slice(before)) {
      expect(x).toContain(`organization_id="${orgA}"`);
    }
    await http().get(`/api/v1/orgs/${orgA}/dashboard?range=99d`).set(headers(ownerA)).expect(400);
  });

  it('onboarding (E08): derivado do estado real e isolado por organização', async () => {
    const instA = await seedInstance(orgA, ownerA.userId);
    const instB = await seedInstance(orgB, ownerB.userId);
    // Coleta válida de B marcada direto (como a ingestão faria): não pode aparecer para A.
    await withTenant(appPool, { orgId: orgB, userId: ownerB.userId }, ({ client }) =>
      client.query(
        'UPDATE database_instances SET first_collection_at = now(), last_collection_at = now() WHERE id = $1',
        [instB],
      ),
    );
    const o = await http().get(`/api/v1/orgs/${orgA}/onboarding`).set(headers(viewerA)).expect(200);
    const ids = o.body.instances.map((r: { instance: { id: string } }) => r.instance.id);
    expect(ids).toContain(instA);
    expect(ids).not.toContain(instB);
    const a = o.body.instances.find((r: { instance: { id: string } }) => r.instance.id === instA);
    expect(a.firstCollectionAt).toBeNull();
    const ob = await http().get(`/api/v1/orgs/${orgB}/onboarding`).set(headers(ownerB)).expect(200);
    expect(ob.body.completed).toBe(true);
    expect(ob.body.current).toBeNull();
  });
});

describe('resumo mensal (E10-33, T-169)', () => {
  const url = (org: string, rest = '') => `/api/v1/orgs/${org}/monthly-summary${rest}`;

  it('todos os papéis com leitura abrem; billing não; cada organização vê só os próprios dados', async () => {
    await seedFinding(orgA, ownerA.userId);
    // O achado acima usa o now() do banco; o relógio da API parou no começo da suíte.
    h.clock.set(new Date());
    const list = await http().get(url(orgA)).set(headers(viewerA)).expect(200);
    const month = list.body.months[0].month as string;
    expect(list.body.months[0].closed).toBe(false);
    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const res = await http()
        .get(url(orgA, `/${month}`))
        .set(headers(s))
        .expect(200);
      const summary = monthlySummarySchema.parse(res.body);
      expect(summary.totals.opened).toBeGreaterThanOrEqual(1);
      expect(summary.attention[0]!.action).toBe('Verifique o serviço');
      // Sem nenhuma coleta: não inventa tempo no ar.
      expect(summary.totals.uptimeRatio).toBeNull();
    }
    for (const path of ['', `/${month}`]) {
      const denied = await http().get(url(orgA, path)).set(headers(billingA)).expect(403);
      expect(denied.body.code).toBe('ORG_FORBIDDEN');
    }
    const b = await http()
      .get(url(orgB, `/${month}`))
      .set(headers(ownerB))
      .expect(200);
    // Os ids do resumo de cada uma são exatamente os que o banco guarda para ela.
    const a = await http()
      .get(url(orgA, `/${month}`))
      .set(headers(ownerA))
      .expect(200);
    const idsOf = (org: string, table: string, where: string) =>
      withTenant(appPool, { orgId: org }, async ({ client }) =>
        (
          await client.query<{ id: string }>(
            `SELECT id FROM ${table} WHERE organization_id = $1 AND ${where}`,
            [org],
          )
        ).rows.map((r) => r.id),
      );
    for (const [org, body] of [
      [orgA, a.body],
      [orgB, b.body],
    ] as const) {
      const banks = await idsOf(org, 'database_instances', 'deleted_at IS NULL');
      const found = await idsOf(org, 'findings', 'true');
      expect(body.banks.map((x: { id: string }) => x.id).sort()).toEqual(banks.sort());
      for (const x of body.attention) expect(found).toContain(x.findingId);
    }

    // Retrato gravado em A: B nem fica sabendo que existe.
    await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query(
        `INSERT INTO monthly_summaries (organization_id, month, version, data)
         VALUES ($1, '2020-02-01', 1, $2)`,
        [orgA, JSON.stringify({ ...b.body, month: '2020-02', closed: true })],
      ),
    );
    await http().get(url(orgA, '/2020-02')).set(headers(viewerA)).expect(200);
    await http().get(url(orgB, '/2020-02')).set(headers(ownerB)).expect(404);
    const listB = await http().get(url(orgB)).set(headers(ownerB)).expect(200);
    expect(listB.body.months).toHaveLength(1);
    await http().get(url(orgA, '/2020-13')).set(headers(viewerA)).expect(400);
    await http().get(url(orgA, '/2020-03')).set(headers(viewerA)).expect(404);
  });

  it('e-mail: desligado por padrão, cada pessoa mexe só no próprio, sem repetir a auditoria', async () => {
    const enabled = async (s: Session, org = orgA) =>
      (await http().get(url(org)).set(headers(s)).expect(200)).body.email.enabled as boolean;
    const set = (s: Session, body: object) =>
      http().patch(url(orgA, '/email')).set(headers(s)).send(body);
    expect(await enabled(viewerA)).toBe(false);
    await set(billingA, { enabled: true }).expect(403);
    // Não dá para escolher outra pessoa.
    await set(adminA, { enabled: true, userId: viewerA.userId }).expect(400);
    await http()
      .patch(url(orgA, '/email'))
      .set({ Cookie: viewerA.cookie })
      .send({ enabled: true })
      .expect(403);
    await set(viewerA, { enabled: true }).expect(200);
    await set(viewerA, { enabled: true }).expect(200);
    expect(await enabled(viewerA)).toBe(true);
    expect(await enabled(ownerA)).toBe(false);
    expect(await enabled(ownerB, orgB)).toBe(false);
    await set(viewerA, { enabled: false }).expect(200);
    expect(await enabled(viewerA)).toBe(false);
    const audit = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs?limit=100`)
      .set(headers(ownerA))
      .expect(200);
    expect(
      audit.body.items
        .map((e: { action: string }) => e.action)
        .filter((a: string) => a.startsWith('monthly_summary.')),
    ).toEqual(['monthly_summary.email_disabled', 'monthly_summary.email_enabled']);
  });
});

describe('painéis personalizáveis (E10-08, E10-10)', () => {
  const W = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'org.status',
    x: 0,
    y: 0,
    w: 4,
    h: 2,
    ...extra,
  });
  const layout = (widgets: unknown[]) => ({ version: 1, widgets });
  async function seedInstance(orgId: string, userId: string): Promise<string> {
    const agentId = newId();
    const instanceId = newId();
    await withTenant(appPool, { orgId, userId }, async ({ client }) => {
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, $3, 'linux', $4, now())`,
        [agentId, orgId, `Servidor ${agentId}`, userId],
      );
      await client.query(
        `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
         VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
        [instanceId, orgId, agentId, `Banco Fixado ${instanceId}`, userId],
      );
    });
    return instanceId;
  }
  const create = (s: Session, orgId: string, body: Record<string, unknown>) =>
    http().post(`/api/v1/orgs/${orgId}/panels`).set(headers(s)).send(body);

  it('privado só do dono; compartilhado lido por todos e alterado só pelo dono; B não vê nada', async () => {
    const mine = await create(memberA, orgA, {
      name: 'Meu painel',
      layout: layout([W('a')]),
    }).expect(201);
    expect(mine.body).toMatchObject({ visibility: 'private', mine: true, revision: 1, widgets: 1 });
    const path = `/api/v1/orgs/${orgA}/panels/${mine.body.id}`;
    // Privado: outro membro da mesma organização não vê (404, nem a existência).
    await http().get(path).set(headers(adminA)).expect(404);
    expect(
      (
        await http().get(`/api/v1/orgs/${orgA}/panels`).set(headers(adminA)).expect(200)
      ).body.items.some((p: { id: string }) => p.id === mine.body.id),
    ).toBe(false);

    const shared = await http()
      .patch(path)
      .set(headers(memberA))
      .send({ revision: 1, visibility: 'organization' })
      .expect(200);
    expect(shared.body).toMatchObject({ visibility: 'organization', revision: 2 });
    const seen = await http().get(path).set(headers(viewerA)).expect(200);
    expect(seen.body).toMatchObject({ mine: false, layout: { version: 1 } });
    await http().patch(path).set(headers(adminA)).send({ revision: 2, name: 'x' }).expect(403);
    await http().delete(path).set(headers(ownerA)).expect(403);
    // Outra organização: 404 até pelo caminho da própria organização.
    await http()
      .get(`/api/v1/orgs/${orgB}/panels/${mine.body.id}`)
      .set(headers(ownerB))
      .expect(404);
    expect(
      (
        await http().get(`/api/v1/orgs/${orgB}/panels`).set(headers(ownerB)).expect(200)
      ).body.items.some((p: { id: string }) => p.id === mine.body.id),
    ).toBe(false);

    // Auditoria: criação e compartilhamento.
    const audit = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query<{ action: string }>(
        'SELECT action FROM audit_logs WHERE target_id = $1 ORDER BY occurred_at',
        [mine.body.id],
      ),
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['panel.created', 'panel.shared']);

    await http().delete(path).set(headers(memberA)).expect(204);
    await http().get(path).set(headers(viewerA)).expect(404);
  });

  it('papéis: viewer cria painel só para si; compartilhar exige panels.share; billing não entra', async () => {
    await create(viewerA, orgA, { name: 'Do viewer' }).expect(201);
    await create(viewerA, orgA, { name: 'Do viewer 2', visibility: 'organization' }).expect(403);
    await create(billingA, orgA, { name: 'Financeiro' }).expect(403);
    await http().get(`/api/v1/orgs/${orgA}/panels`).set(headers(billingA)).expect(403);
    // Sem CSRF: recusado.
    await http()
      .post(`/api/v1/orgs/${orgA}/panels`)
      .set({ Cookie: memberA.cookie })
      .send({ name: 'x' })
      .expect(403);
  });

  it('layout inválido, enorme ou em versão antiga; revisão desatualizada; banco de fora', async () => {
    for (const bad of [
      layout([W('a', { type: 'sql.livre' })]),
      layout([W('a', { x: 11, w: 4 })]),
      layout([W('a'), W('a')]),
      layout([W('a', { query: 'up' })]),
      layout(Array.from({ length: 61 }, (_, i) => W(`w${i}`, { y: i }))),
    ]) {
      const r = await create(ownerA, orgA, { name: 'Ruim', layout: bad }).expect(400);
      expect(r.body.code).toBe('VALIDATION_FAILED');
    }
    for (const version of [0, 2]) {
      const r = await create(ownerA, orgA, {
        name: 'Versão',
        layout: { version, widgets: [] },
      }).expect(422);
      expect(r.body.code).toBe('PANEL_LAYOUT_VERSION');
    }
    // Corpo enorme: barrado antes de chegar ao serviço.
    await create(ownerA, orgA, {
      name: 'Grande',
      layout: layout([W('a', { pad: 'x'.repeat(200_000) })]),
    }).expect(413);
    // Acima do limite de widgets da organização (E10-10: 40), abaixo do teto do schema (60).
    const many = await create(ownerA, orgA, {
      name: 'Muitos',
      layout: layout(Array.from({ length: 41 }, (_, i) => W(`w${i}`, { y: i }))),
    }).expect(403);
    expect(many.body.code).toBe('ENTITLEMENT_LIMIT_EXCEEDED');

    // Widget fixado em banco de outra organização.
    const instB = await seedInstance(orgB, ownerB.userId);
    const foreign = await create(ownerA, orgA, {
      name: 'Banco de fora',
      layout: layout([W('a', { type: 'db.active_sessions', instanceId: instB })]),
    }).expect(422);
    expect(foreign.body.code).toBe('PANEL_INSTANCE_UNKNOWN');
    const instA = await seedInstance(orgA, ownerA.userId);
    const ok = await create(ownerA, orgA, {
      name: 'Banco daqui',
      layout: layout([W('a', { type: 'db.active_sessions', instanceId: instA })]),
    }).expect(201);

    // Duas abas: a segunda a salvar com a revisão velha recebe 409.
    const path = `/api/v1/orgs/${orgA}/panels/${ok.body.id}`;
    await http().patch(path).set(headers(ownerA)).send({ revision: 1, name: 'Aba 1' }).expect(200);
    const stale = await http()
      .patch(path)
      .set(headers(ownerA))
      .send({ revision: 1, name: 'Aba 2' })
      .expect(409);
    expect(stale.body.code).toBe('PANEL_REVISION_CONFLICT');

    // Layout gravado em outro formato (a versão do schema não é a atual): abre com aviso; o dono salva por cima.
    await withTenant(appPool, { orgId: orgA, userId: ownerA.userId }, ({ client }) =>
      client.query(`UPDATE panels SET layout_version = 99, layout = '{"cols": 12}' WHERE id = $1`, [
        ok.body.id,
      ]),
    );
    const old = await http().get(path).set(headers(ownerA)).expect(200);
    expect(old.body.layout).toBeNull();
    expect(old.body.layoutError).toContain('formato antigo');
    const fixed = await http()
      .patch(path)
      .set(headers(ownerA))
      .send({ revision: old.body.revision, layout: layout([W('b')]) })
      .expect(200);
    expect(fixed.body.layout.widgets).toHaveLength(1);
  });

  it('limite de painéis por organização conta também os privados dos outros (E10-10)', async () => {
    // 200 painéis (o limite técnico) gravados direto, como privados de owner B.
    await withTenant(appPool, { orgId: orgB, userId: ownerB.userId }, async ({ client }) => {
      for (let i = 0; i < 200; i++) {
        await client.query(
          `INSERT INTO panels (id, organization_id, owner_user_id, name, layout_version, layout)
           VALUES ($1, $2, $3, $4, 1, '{"version":1,"widgets":[]}')`,
          [newId(), orgB, ownerB.userId, `P${i}`],
        );
      }
    });
    const r = await create(ownerB, orgB, { name: 'Um a mais' }).expect(403);
    expect(r.body.code).toBe('ENTITLEMENT_LIMIT_EXCEEDED');
    // A contagem só olha a organização do contexto: A continua criando.
    await create(memberA, orgA, { name: 'Em A' }).expect(201);
    await withTenant(appPool, { orgId: orgB, userId: ownerB.userId }, ({ client }) =>
      client.query(`UPDATE panels SET deleted_at = now() WHERE organization_id = $1`, [orgB]),
    );
    await create(ownerB, orgB, { name: 'Depois de remover' }).expect(201);
  });
});

describe('últimas coletas (E10-11)', () => {
  it('cada organização vê só as próprias séries; billing não lê; banco de B pela org A → 404', async () => {
    const agentA = newId();
    const instA = newId();
    const agentB = newId();
    const instB = newId();
    for (const [org, user, agentId, instId] of [
      [orgA, ownerA.userId, agentA, instA],
      [orgB, ownerB.userId, agentB, instB],
    ] as const) {
      await withTenant(appPool, { orgId: org, userId: user }, async ({ client }) => {
        await client.query(
          `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
           VALUES ($1, $2, $3, 'linux', $4, now())`,
          [agentId, org, `Servidor ${agentId}`, user],
        );
        await client.query(
          `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
           VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
          [instId, org, agentId, `Banco Coletas ${instId}`, user],
        );
      });
    }
    const line = (org: string, inst: string, value: number) => ({
      metric: {
        __name__: 'db_active_sessions',
        organization_id: org,
        agent_id: 'x',
        instance_id: inst,
        collector: 'postgresql.sessions',
        database: 'erp',
      },
      timestamps: [Date.now() - 30_000],
      values: [value],
    });
    metricsReader.lines.push(line(orgA, instA, 5), line(orgB, instB, 77));

    for (const s of [ownerA, adminA, memberA, viewerA]) {
      const res = await http()
        .get(`/api/v1/orgs/${orgA}/latest-data?targetId=${instA}&q=erp`)
        .set(headers(s))
        .expect(200);
      expect(res.body.target.id).toBe(instA);
      const values = res.body.items.map((i: { value: number | null }) => i.value);
      expect(values).toContain(5);
      expect(values).not.toContain(77);
    }
    await http()
      .get(`/api/v1/orgs/${orgA}/latest-data?targetId=${instA}`)
      .set(headers(billingA))
      .expect(403);
    await http()
      .get(`/api/v1/orgs/${orgA}/latest-data?targetId=${instB}`)
      .set(headers(ownerA))
      .expect(404);
    await http()
      .get(`/api/v1/orgs/${orgA}/latest-data/history?targetId=${instB}&metric=db_active_sessions`)
      .set(headers(ownerA))
      .expect(404);
    expect(
      metricsReader.selectors.some((x) =>
        x.includes(`organization_id="${orgA}",instance_id="${instB}"`),
      ),
    ).toBe(false);
    const hist = await http()
      .get(
        `/api/v1/orgs/${orgA}/latest-data/history?targetId=${instA}&metric=db_active_sessions&labels=${encodeURIComponent('{"database":"erp"}')}&range=15m`,
      )
      .set(headers(viewerA))
      .expect(200);
    expect(hist.body.series.points.some((p: [number, number | null]) => p[1] === 5)).toBe(true);
    // Rótulo fora da lista permitida, métrica fora do catálogo e limite acima do teto → 400.
    for (const bad of [
      `history?targetId=${instA}&metric=db_up&labels=${encodeURIComponent('{"organization_id":"x"}')}`,
      `history?targetId=${instA}&metric=nao_existe`,
      `?targetId=${instA}&limit=1000`,
    ]) {
      await http()
        .get(`/api/v1/orgs/${orgA}/latest-data${bad.startsWith('?') ? '' : '/'}${bad}`)
        .set(headers(ownerA))
        .expect(400);
    }
  });
});

describe('filtros globais do painel (E10-09)', () => {
  it('banco de outra organização no filtro: nada dele aparece; filtro inválido → 400', async () => {
    const agentB = newId();
    const instB = newId();
    await withTenant(appPool, { orgId: orgB, userId: ownerB.userId }, async ({ client }) => {
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, $3, 'linux', $4, now())`,
        [agentB, orgB, `Servidor ${agentB}`, ownerB.userId],
      );
      await client.query(
        `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
         VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
        [instB, orgB, agentB, `Banco Filtro ${instB}`, ownerB.userId],
      );
    });
    const res = await http()
      .get(`/api/v1/orgs/${orgA}/dashboard?instanceId=${instB}`)
      .set(headers(viewerA))
      .expect(200);
    expect(res.body.instances).toEqual([]);
    // O filtro pedido volta como eco; fora dele, nada do banco de B (id, nome ou agente).
    const { filters, ...rest } = res.body;
    expect(filters).toEqual({ instanceId: instB, environment: null });
    expect(JSON.stringify(rest)).not.toContain(instB);
    expect(JSON.stringify(rest)).not.toContain(agentB);
    await http()
      .get(`/api/v1/orgs/${orgA}/dashboard?environment=prod`)
      .set(headers(viewerA))
      .expect(400);
    await http()
      .get(`/api/v1/orgs/${orgA}/dashboard?instanceId=1%20OR%201%3D1`)
      .set(headers(viewerA))
      .expect(400);
  });
});

describe('gestão de bancos: editar e remover', () => {
  async function seed(orgId: string, userId: string): Promise<string> {
    const agentId = newId();
    const instanceId = newId();
    await withTenant(appPool, { orgId, userId }, async ({ client }) => {
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, $3, 'linux', $4, now())`,
        [agentId, orgId, `Servidor ${agentId}`, userId],
      );
      await client.query(
        `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
         VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
        [instanceId, orgId, agentId, `Banco Gestão ${instanceId}`, userId],
      );
    });
    return instanceId;
  }
  const audits = (orgId: string, action: string, target: string) =>
    withTenant(appPool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM audit_logs WHERE action = $1 AND target_id = $2',
        [action, target],
      );
      return Number(rows[0]!.n);
    });

  it('texto das consultas: só dono e administrador desligam; financeiro nem lê (D-25)', async () => {
    const inst = await seed(orgA, ownerA.userId);
    const path = `/api/v1/orgs/${orgA}/instances/${inst}/query-texts`;
    for (const s of [memberA, viewerA, billingA]) {
      await http().delete(path).set(headers(s)).expect(403);
    }
    await http().get(path).set(headers(billingA)).expect(403);
    await http().get(path).set(headers(viewerA)).expect(200);
    await http().delete(path).set({ Cookie: ownerA.cookie }).expect(403); // sem CSRF
    for (const s of [adminA, ownerA]) await http().delete(path).set(headers(s)).expect(204);
  });

  it('papéis: viewer e billing não editam nem removem; member, admin e owner editam', async () => {
    const inst = await seed(orgA, ownerA.userId);
    const path = `/api/v1/orgs/${orgA}/instances/${inst}`;
    for (const s of [viewerA, billingA]) {
      await http().patch(path).set(headers(s)).send({ name: 'Nome novo' }).expect(403);
      await http().delete(path).set(headers(s)).expect(403);
    }
    for (const [i, s] of [memberA, adminA, ownerA].entries()) {
      const r = await http()
        .patch(path)
        .set(headers(s))
        .send({
          name: `Banco editado ${i} ${inst}`,
          environment: 'staging',
          collectionIntervalSeconds: 60,
        })
        .expect(200);
      expect(r.body).toMatchObject({ environment: 'staging', collectionIntervalSeconds: 60 });
    }
    expect(await audits(orgA, 'instance.updated', inst)).toBe(3);
    // Sem CSRF: recusado.
    await http().patch(path).set({ Cookie: ownerA.cookie }).send({ name: 'x y' }).expect(403);
  });

  it('engine muda antes da primeira coleta e fica travada depois (409)', async () => {
    const inst = await seed(orgA, ownerA.userId);
    const path = `/api/v1/orgs/${orgA}/instances/${inst}`;
    await http().patch(path).set(headers(memberA)).send({ engine: 'sqlserver' }).expect(200);
    await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query('UPDATE database_instances SET first_collection_at = now() WHERE id = $1', [
        inst,
      ]),
    );
    const r = await http()
      .patch(path)
      .set(headers(memberA))
      .send({ engine: 'postgresql' })
      .expect(409);
    expect(r.body.code).toBe('INSTANCE_ENGINE_LOCKED');
    // Nome e ambiente continuam editáveis.
    await http().patch(path).set(headers(memberA)).send({ environment: 'other' }).expect(200);
    await http().patch(path).set(headers(memberA)).send({}).expect(400);
  });

  it('remover: some da lista, do painel, do onboarding e da config; outra organização intacta', async () => {
    const inst = await seed(orgA, ownerA.userId);
    const instB = await seed(orgB, ownerB.userId);
    // A não remove o banco de B pelo próprio caminho.
    await http().delete(`/api/v1/orgs/${orgA}/instances/${instB}`).set(headers(ownerA)).expect(404);
    await http().get(`/api/v1/orgs/${orgB}/instances/${instB}`).set(headers(ownerB)).expect(200);

    await http().delete(`/api/v1/orgs/${orgA}/instances/${inst}`).set(headers(memberA)).expect(204);
    expect(await audits(orgA, 'instance.removed', inst)).toBe(1);
    await http().get(`/api/v1/orgs/${orgA}/instances/${inst}`).set(headers(ownerA)).expect(404);
    await http()
      .get(`/api/v1/orgs/${orgA}/instances/${inst}/dashboard`)
      .set(headers(ownerA))
      .expect(404);
    await http().delete(`/api/v1/orgs/${orgA}/instances/${inst}`).set(headers(ownerA)).expect(404);
    const has = (body: unknown) => JSON.stringify(body).includes(inst);
    expect(
      has((await http().get(`/api/v1/orgs/${orgA}/instances`).set(headers(ownerA))).body),
    ).toBe(false);
    expect(
      has((await http().get(`/api/v1/orgs/${orgA}/onboarding`).set(headers(ownerA))).body),
    ).toBe(false);
    expect(
      has((await http().get(`/api/v1/orgs/${orgA}/dashboard`).set(headers(ownerA))).body),
    ).toBe(false);
    // A linha continua lá (deleted_at), para auditoria e histórico; nada apagado.
    const kept = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query('SELECT deleted_at FROM database_instances WHERE id = $1', [inst]),
    );
    expect(kept.rows[0].deleted_at).not.toBeNull();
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

describe('encerramento e expurgo de organização (E01-23)', () => {
  /** Como dono das tabelas, sem o FORCE do RLS, numa transação desfeita no fim (só teste). */
  async function countAsOwner(sql: string, params: unknown[]): Promise<number> {
    const c = await migrator.connect();
    try {
      await c.query('BEGIN');
      for (const t of [
        'organizations',
        'memberships',
        'invitations',
        'audit_logs',
        'agents',
        'agent_enrollment_tokens',
        'database_instances',
        'panels',
        'alert_destinations',
        'alert_events',
        'alert_deliveries',
        'maintenance_windows',
        'alert_email_usage',
        'monthly_summaries',
        'monthly_summary_days',
        'monthly_summary_subscribers',
      ]) {
        await c.query(`ALTER TABLE advisor.${t} NO FORCE ROW LEVEL SECURITY`);
      }
      const { rows } = await c.query<{ n: string }>(sql, params);
      return Number(rows[0]!.n);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  async function makePurgeDue(orgId: string) {
    const c = await migrator.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await c.query(
        // Vencido para os dois relógios: o do serviço (reabrir) e o do banco (expurgo).
        `UPDATE advisor.organizations
            SET purge_after = LEAST(now(), $2::timestamptz) - interval '1 minute'
          WHERE id = $1`,
        [orgId, h.clock.now().toISOString()],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
  }

  it('toda tabela com organization_id tem política de expurgo (senão o DELETE falharia)', async () => {
    const { rows } = await migrator.query<{ table_name: string }>(
      `SELECT c.table_name FROM information_schema.columns c
        WHERE c.table_schema = 'advisor' AND c.column_name = 'organization_id'
          AND NOT EXISTS (SELECT 1 FROM pg_policies p
                           WHERE p.schemaname = 'advisor' AND p.tablename = c.table_name
                             AND p.cmd = 'DELETE')`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([]);
  });

  it('encerrar, bloquear, reabrir e apagar após o prazo', async () => {
    const orgG = await createOrg(ownerB, 'Gama Encerrada');
    // Painel privado: o expurgo tem de apagá-lo mesmo sem usuário no contexto (0010).
    await http()
      .post(`/api/v1/orgs/${orgG}/panels`)
      .set(headers(ownerB))
      .send({ name: 'Privado de Gama' })
      .expect(201);
    await invite(ownerB, orgG, 'member-a@exemplo.test', 'member', memberA);
    // Convite pendente: deve ser revogado no encerramento.
    await http()
      .post(`/api/v1/orgs/${orgG}/invitations`)
      .set(headers(ownerB))
      .send({ email: 'viewer-a@exemplo.test', role: 'viewer' })
      .expect(201);
    const pendingToken = lastLink('invitationUrl');
    // Agente, comando de instalação e banco também precisam sumir no expurgo (migration 0004).
    const agentG = await http()
      .post(`/api/v1/orgs/${orgG}/agents`)
      .set(headers(ownerB))
      .send({ name: 'Servidor Gama', os: 'windows' })
      .expect(201);
    await http()
      .post(`/api/v1/orgs/${orgG}/agents/${agentG.body.id}/enrollments`)
      .set(headers(ownerB))
      .expect(201);
    const instanceG = await http()
      .post(`/api/v1/orgs/${orgG}/agents/${agentG.body.id}/instances`)
      .set(headers(ownerB))
      .send({ name: 'Banco Gama', engine: 'oracle', environment: 'staging' })
      .expect(201);
    // Foto de quem causa o bloqueio (0011): sai antes do banco, senão a FK barraria o expurgo.
    await withTenant(appPool, { orgId: orgG }, ({ client }) =>
      client.query(
        `INSERT INTO blocking_snapshots (instance_id, organization_id, collected_at, sessions)
         VALUES ($1, $2, now(), '[]')`,
        [instanceG.body.id, orgG],
      ),
    );
    // Texto das consultas (0020): sai em cascata com o banco, sem mudar a função de expurgo.
    await withTenant(appPool, { orgId: orgG }, async ({ client }) => {
      await client.query(
        `INSERT INTO query_text_consents (instance_id, organization_id, consent_id, enabled_at)
         VALUES ($1, $2, $1, now())`,
        [instanceG.body.id, orgG],
      );
      await client.query(
        `INSERT INTO query_texts (instance_id, organization_id, database_name, query_id, sql_text)
         VALUES ($1, $2, 'gama', '42', 'SELECT nome FROM clientes WHERE id = ?')`,
        [instanceG.body.id, orgG],
      );
    });

    // Resumo mensal (0018): sai por ON DELETE CASCADE.
    await withTenant(appPool, { orgId: orgG }, async ({ client }) => {
      await client.query(
        `INSERT INTO monthly_summaries (organization_id, month, version, data)
         VALUES ($1, '2020-01-01', 1, '{}')`,
        [orgG],
      );
      await client.query(
        `INSERT INTO monthly_summary_days (organization_id, instance_id, day, data)
         VALUES ($1, $2, '2020-01-01', '{}')`,
        [orgG, instanceG.body.id],
      );
      await client.query(
        'INSERT INTO monthly_summary_subscribers (organization_id, user_id) VALUES ($1, $2)',
        [orgG, ownerB.userId],
      );
    });

    // Só owner, e digitando o nome certo.
    await http()
      .post(`/api/v1/orgs/${orgG}/close`)
      .set(headers(memberA))
      .send({ confirmName: 'Gama Encerrada' })
      .expect(403);
    await http()
      .post(`/api/v1/orgs/${orgG}/close`)
      .set(headers(ownerB))
      .send({ confirmName: 'gama' })
      .expect(400);
    const closed = await http()
      .post(`/api/v1/orgs/${orgG}/close`)
      .set(headers(ownerB))
      .send({ confirmName: 'Gama Encerrada' })
      .expect(200);
    const days =
      (Date.parse(closed.body.purgeAfter) - Date.parse(closed.body.closedAt)) / 86_400_000;
    expect(days).toBe(30);

    // Bloqueada para todos, inclusive o owner; some das listas.
    await http().get(`/api/v1/orgs/${orgG}`).set(headers(memberA)).expect(404);
    await http().get(`/api/v1/orgs/${orgG}`).set(headers(ownerB)).expect(404);
    const listed = await http().get('/api/v1/orgs').set(headers(memberA)).expect(200);
    expect(
      listed.body.items.map((i: { organization: { id: string } }) => i.organization.id),
    ).not.toContain(orgG);
    await http()
      .post('/api/v1/invitations/accept')
      .set(headers(viewerA))
      .send({ token: pendingToken })
      .expect(400);

    // Só o owner vê na lista de encerradas e pode reabrir.
    const mine = await http().get('/api/v1/closed-orgs').set(headers(ownerB)).expect(200);
    expect(
      mine.body.items.map((i: { organization: { id: string } }) => i.organization.id),
    ).toContain(orgG);
    const notMine = await http().get('/api/v1/closed-orgs').set(headers(memberA)).expect(200);
    expect(notMine.body.items).toEqual([]);
    await http().post(`/api/v1/closed-orgs/${orgG}/reopen`).set(headers(memberA)).expect(404);

    // Dentro do prazo, o expurgo não apaga.
    expect(await purgeClosedOrganizations(appPool)).not.toContain(orgG);

    await http().post(`/api/v1/closed-orgs/${orgG}/reopen`).set(headers(ownerB)).expect(200);
    await http().get(`/api/v1/orgs/${orgG}`).set(headers(memberA)).expect(200);

    // Encerra de novo e vence o prazo.
    await http()
      .post(`/api/v1/orgs/${orgG}/close`)
      .set(headers(ownerB))
      .send({ confirmName: 'Gama Encerrada' })
      .expect(200);
    await makePurgeDue(orgG);
    await http().post(`/api/v1/closed-orgs/${orgG}/reopen`).set(headers(ownerB)).expect(404);

    // O papel da aplicação não apaga diretamente; só pela função de expurgo.
    await expect(
      appPool.query('DELETE FROM advisor.organizations WHERE id = $1', [orgG]),
    ).rejects.toMatchObject({ code: '42501' });

    expect(await purgeClosedOrganizations(appPool)).toEqual([orgG]);
    for (const t of [
      'organizations WHERE id',
      'memberships WHERE organization_id',
      'invitations WHERE organization_id',
      'audit_logs WHERE organization_id',
      'agents WHERE organization_id',
      'agent_enrollment_tokens WHERE organization_id',
      'database_instances WHERE organization_id',
      'panels WHERE organization_id',
      'alert_destinations WHERE organization_id',
      'alert_events WHERE organization_id',
      'alert_deliveries WHERE organization_id',
      'maintenance_windows WHERE organization_id',
      'alert_email_usage WHERE organization_id',
      'monthly_summaries WHERE organization_id',
      'monthly_summary_days WHERE organization_id',
      'monthly_summary_subscribers WHERE organization_id',
      'query_text_consents WHERE organization_id',
      'query_texts WHERE organization_id',
    ]) {
      expect(await countAsOwner(`SELECT count(*) AS n FROM advisor.${t} = $1`, [orgG])).toBe(0);
    }
    expect(
      await countAsOwner(
        `SELECT count(*) AS n FROM advisor.audit_logs
          WHERE action = 'organization.purged' AND target_id = $1 AND organization_id IS NULL`,
        [orgG],
      ),
    ).toBe(1);

    // As demais organizações seguem intactas.
    await http().get(`/api/v1/orgs/${orgA}`).set(headers(ownerA)).expect(200);
    await http().get(`/api/v1/orgs/${orgB}`).set(headers(ownerB)).expect(200);
    expect(await purgeClosedOrganizations(appPool)).toEqual([]);
  });
});

// Fica por último: cobra o plano de tudo o que os testes acima executaram.
describe('desempenho', () => {
  it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
    expect(plans.seen()).toBeGreaterThan(40);
    expect(await plans.unindexed()).toEqual([]);
  });
});
