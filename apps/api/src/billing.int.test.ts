/**
 * Vida do cliente pela API, com PostgreSQL real e RLS: piloto, teste, só consulta, contratação
 * simulada, webhook assinado, papéis e encerramento. O ciclo pelo tempo está em packages/billing.
 */
import { type BillingService, importCatalog, processDueEvents } from '@advisor/billing';
import { type EmailJob, FEATURE_KEYS, LIMIT_KEYS } from '@advisor/contracts';
import { createLogger, FixedClock, newId } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools } from '@advisor/database/testing';
import { FAKE_SIGNATURE_HEADER, FakePaymentProvider } from '@advisor/payments';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp, unlimitedRateLimitStore } from './test/harness';
import { BILLING_SERVICE } from './tokens';

const { migrator, app: pool } = testPools();
const DAY = 86_400_000;
const T0 = new Date();
const clock = new FixedClock(T0);
const provider = new FakePaymentProvider('segredo-de-teste', clock);
const logger = createLogger({ name: 'billing-test', level: 'fatal' });
const sent: EmailJob[] = [];

/** Duas instalações sobre o mesmo banco: a de hoje (piloto) e uma com o teste ligado. */
let pilotApp: Harness;
let trialApp: Harness;

interface User {
  email: string;
  headers: Record<string, string>;
}
const PASSWORD = 'senha-muito-segura';
const http = (h: Harness) => request(h.app.getHttpServer());
const token = (key: string) =>
  new URLSearchParams(new URL(sent.findLast((j) => j.data[key])!.data[key]!).hash.slice(1)).get(
    'token',
  )!;

/** Entra (de novo, quando o relógio andou e a sessão venceu). */
async function login(u: User): Promise<void> {
  const res = await http(pilotApp)
    .post('/api/v1/auth/login')
    .send({ email: u.email, password: PASSWORD })
    .expect(200);
  const raw = res.headers['set-cookie'] as unknown as string[];
  const pick = (n: string) => raw.find((c) => c.startsWith(`${n}=`))!.split(';')[0]!;
  const csrf = pick('__Host-adv_csrf');
  u.headers = {
    Cookie: [pick('__Host-adv_access'), csrf].join('; '),
    'X-CSRF-Token': csrf.split('=')[1]!,
  };
}
let seq = 0;
async function signUp(): Promise<User> {
  const u: User = { email: `pessoa${++seq}@exemplo.test`, headers: {} };
  const http_ = http(pilotApp);
  await http_
    .post('/api/v1/auth/register')
    .send({ email: u.email, password: PASSWORD, name: 'Pessoa' })
    .expect(202);
  await http(pilotApp)
    .post('/api/v1/auth/verify-email')
    .send({ token: token('verificationUrl') })
    .expect(204);
  await login(u);
  return u;
}
async function createOrg(h: Harness, u: User): Promise<string> {
  const res = await http(h)
    .post('/api/v1/orgs')
    .set(u.headers)
    .send({ name: `Empresa ${++seq}` })
    .expect(201);
  return res.body.organization.id;
}
const billingUrl = (orgId: string, path: string) => `/api/v1/orgs/${orgId}/billing/${path}`;
const get = (h: Harness, u: User, orgId: string, path: string) =>
  http(h).get(billingUrl(orgId, path)).set(u.headers);
const post = (h: Harness, u: User, orgId: string, path: string, body: object = {}) =>
  http(h)
    .post(billingUrl(orgId, path))
    .set({ ...u.headers, 'Idempotency-Key': newId() })
    .send(body);
const addAgent = (h: Harness, u: User, orgId: string) =>
  http(h)
    .post(`/api/v1/orgs/${orgId}/agents`)
    .set(u.headers)
    .send({ name: `Servidor ${++seq}`, os: 'linux' });

const service = () => trialApp.app.get<BillingService>(BILLING_SERVICE);
const work = () => processDueEvents({ pool, clock, logger, billing: service() });
const priceId = async (h: Harness, u: User, orgId: string) =>
  (await get(h, u, orgId, 'plans').expect(200)).body.items[0].prices[0].id as string;
async function contract(h: Harness, u: User, orgId: string) {
  const { body } = await post(h, u, orgId, 'checkout', {
    priceId: await priceId(h, u, orgId),
  }).expect(200);
  await post(h, u, orgId, `checkout/${body.id}/simulate`, { outcome: 'confirmed' }).expect(202);
  await work();
  return body;
}

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  const common = {
    pool,
    clock,
    rateLimitStore: unlimitedRateLimitStore,
    emailOutbox: { enqueue: async (j: EmailJob) => void sent.push(j) },
    paymentProvider: provider,
  };
  pilotApp = await startTestApp(common);
  trialApp = await startTestApp({ ...common, env: { BILLING_NEW_ORGS: 'trial' } });
}, 60_000);

afterAll(async () => {
  await pilotApp?.app.close();
  await trialApp?.app.close();
  await pool.end();
  await migrator.end();
});

describe('sem catálogo publicado', () => {
  it('teste ligado sem plano de teste: 503 e a organização não é criada', async () => {
    const u = await signUp();
    const res = await http(trialApp)
      .post('/api/v1/orgs')
      .set(u.headers)
      .send({ name: 'Sem teste' })
      .expect(503);
    expect(res.body.code).toBe('BILLING_TRIAL_UNAVAILABLE');
    const list = await http(trialApp).get('/api/v1/orgs').set(u.headers).expect(200);
    expect(list.body.items).toEqual([]);
    expect((await http(pilotApp).get('/api/v1/public/plans').expect(200)).body.items).toEqual([]);

    // Valores fictícios, só para os testes abaixo.
    const terms = (agents: number) => ({
      features: Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])),
      limits: {
        ...Object.fromEntries(LIMIT_KEYS.map((k) => [k, 100])),
        'agents.max': agents,
      },
    });
    await importCatalog(
      migrator,
      {
        plans: [
          { code: 'teste', name: 'Teste', version: 1, trialDays: 10, ...terms(1) },
          {
            code: 'basico',
            name: 'Básico',
            version: 1,
            graceDays: 5,
            ...terms(3),
            prices: [{ interval: 'month', amountCents: 1000, currency: 'BRL' }],
          },
        ],
      },
      clock.now(),
    );
  });
});

describe('organização piloto', () => {
  it('segue com a política piloto, inclusive se começar a contratar e desistir', async () => {
    const u = await signUp();
    const orgId = await createOrg(pilotApp, u);
    const pilot = async () => {
      const access = await get(pilotApp, u, orgId, 'access').expect(200);
      expect(access.body.access).toBe('pilot');
      const e = await get(pilotApp, u, orgId, 'entitlements').expect(200);
      expect(e.body).toMatchObject({ readOnly: false, limits: { 'agents.max': null } });
      await addAgent(pilotApp, u, orgId).expect(201);
    };
    await pilot();
    expect((await get(pilotApp, u, orgId, 'overview').expect(200)).body.subscription).toBeNull();
    const { body } = await post(pilotApp, u, orgId, 'checkout', {
      priceId: await priceId(pilotApp, u, orgId),
    }).expect(200);
    await pilot();
    await post(pilotApp, u, orgId, `checkout/${body.id}/cancel`).expect(200);
    await pilot();
  });
});

describe('do teste ao plano', () => {
  it('limites do teste, só consulta no fim e volta com o pagamento', async () => {
    clock.set(T0);
    const u = await signUp();
    const orgId = await createOrg(trialApp, u);
    expect((await get(trialApp, u, orgId, 'access').expect(200)).body).toMatchObject({
      access: 'full',
      status: 'TRIALING',
    });
    const agent = await addAgent(trialApp, u, orgId).expect(201);
    expect((await addAgent(trialApp, u, orgId).expect(403)).body.code).toBe(
      'ENTITLEMENT_LIMIT_EXCEEDED',
    );
    const agentId = agent.body.agent?.id ?? agent.body.id;
    await withTenant(pool, { orgId }, async ({ client }) => {
      await client.query('UPDATE agents SET enrolled_at = now() WHERE id = $1', [agentId]);
      await client.query(
        `INSERT INTO database_instances
           (id, organization_id, agent_id, name, engine, environment, created_by)
         SELECT $1, organization_id, id, 'Banco', 'postgresql', 'production', created_by
           FROM agents WHERE id = $2`,
        [newId(), agentId],
      );
    });
    const evaluated = async () => {
      const { rows } = await pool.query<{ organization_id: string }>(
        'SELECT organization_id FROM advisor.instances_due_for_evaluation()',
      );
      return rows.some((r) => r.organization_id === orgId);
    };
    expect(await evaluated()).toBe(true);

    clock.set(new Date(T0.getTime() + 11 * DAY));
    await service().advance(orgId);
    await login(u);
    expect((await get(trialApp, u, orgId, 'access').expect(200)).body).toMatchObject({
      access: 'read_only',
      status: 'EXPIRED',
    });
    // Consulta continua; cadastro e diagnóstico param; nada some.
    await http(trialApp).get(`/api/v1/orgs/${orgId}/instances`).set(u.headers).expect(200);
    const list = await http(trialApp).get(`/api/v1/orgs/${orgId}/agents`).set(u.headers);
    expect(list.body.items).toHaveLength(1);
    expect((await addAgent(trialApp, u, orgId).expect(403)).body.code).toBe(
      'ENTITLEMENT_READ_ONLY',
    );
    expect(await evaluated()).toBe(false);

    await contract(trialApp, u, orgId);
    const o = (await get(trialApp, u, orgId, 'overview').expect(200)).body;
    expect(o).toMatchObject({
      access: 'full',
      subscription: { status: 'ACTIVE', plan: { name: 'Básico' }, simulated: true },
      checkout: { available: true, simulated: true },
      openInvoice: null,
    });
    await addAgent(trialApp, u, orgId).expect(201);
    expect(await evaluated()).toBe(true);
    const invoices = (await get(trialApp, u, orgId, 'invoices').expect(200)).body.items;
    expect(invoices).toMatchObject([{ status: 'paid', simulated: true }]);
  });
});

describe('webhook', () => {
  it('assinatura inválida não grava nada; provedor desconhecido não existe', async () => {
    const u = await signUp();
    const orgId = await createOrg(pilotApp, u);
    const { body: c } = await post(pilotApp, u, orgId, 'checkout', {
      priceId: await priceId(pilotApp, u, orgId),
    }).expect(200);
    const signed = provider.sign({
      eventId: newId(),
      type: 'payment.confirmed',
      reference: c.id,
      paymentId: newId(),
      method: 'pix',
      amountCents: c.amountCents,
      currency: c.currency,
    });
    const send = (name: string, body: string, headers: Record<string, string>) =>
      http(pilotApp)
        .post(`/api/v1/webhooks/${name}`)
        .set({ 'Content-Type': 'application/json', ...headers })
        .send(body);
    const events = () =>
      withTenant(pool, { orgId }, async ({ client }) => {
        const { rows } = await client.query<{ n: string }>(
          'SELECT count(*) AS n FROM billing_events WHERE organization_id = $1',
          [orgId],
        );
        return Number(rows[0]!.n);
      });
    const raw = signed.body.toString();
    const bad = await send('fake', raw.replace('1000', '1001'), signed.headers).expect(401);
    expect(bad.body.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    await send('fake', raw, {}).expect(401);
    await send('fake', raw, { [FAKE_SIGNATURE_HEADER]: 'x' }).expect(401);
    await send('outro', raw, signed.headers).expect(404);
    expect(await events()).toBe(0);
    await send('fake', raw, signed.headers).expect(200);
    await send('fake', raw, signed.headers).expect(200);
    expect(await events()).toBe(1);
    await work();
    expect((await get(pilotApp, u, orgId, 'access')).body.status).toBe('ACTIVE');
  });
});

describe('papéis e regras da API', () => {
  it('só proprietário e financeiro veem valores; todos sabem a situação', async () => {
    const owner = await signUp();
    const orgId = await createOrg(pilotApp, owner);
    for (const role of ['admin', 'member', 'viewer', 'billing']) {
      const u = await signUp();
      await http(pilotApp)
        .post(`/api/v1/orgs/${orgId}/invitations`)
        .set(owner.headers)
        .send({ email: u.email, role })
        .expect(201);
      await http(pilotApp)
        .post('/api/v1/invitations/accept')
        .set(u.headers)
        .send({ token: token('invitationUrl') })
        .expect(200);
      const allowed = role === 'billing' ? 200 : 403;
      for (const path of ['overview', 'plans', 'invoices']) {
        await get(pilotApp, u, orgId, path).expect(allowed);
      }
      await get(pilotApp, u, orgId, 'access').expect(200);
      if (role !== 'billing') {
        await post(pilotApp, u, orgId, 'subscription/cancel', { when: 'now' }).expect(403);
      }
    }
  });

  it('contratar exige Idempotency-Key; cancelar piloto não existe', async () => {
    const u = await signUp();
    const orgId = await createOrg(pilotApp, u);
    const res = await http(pilotApp)
      .post(billingUrl(orgId, 'checkout'))
      .set(u.headers)
      .send({ priceId: newId() })
      .expect(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_INVALID');
    await post(pilotApp, u, orgId, 'subscription/cancel', { when: 'now' }).expect(409);
  });
});

describe('encerramento da organização (D-12)', () => {
  it('para a cobrança, reabre com o que já foi pago e o expurgo apaga tudo', async () => {
    const u = await signUp();
    const orgId = await createOrg(pilotApp, u);
    await contract(pilotApp, u, orgId);
    const org = await http(pilotApp).get(`/api/v1/orgs/${orgId}`).set(u.headers).expect(200);
    const close = () =>
      http(pilotApp)
        .post(`/api/v1/orgs/${orgId}/close`)
        .set(u.headers)
        .send({ confirmName: org.body.organization.name })
        .expect(200);
    await close();
    await http(pilotApp).post(`/api/v1/closed-orgs/${orgId}/reopen`).set(u.headers).expect(200);
    expect((await get(pilotApp, u, orgId, 'overview').expect(200)).body).toMatchObject({
      access: 'full',
      subscription: { status: 'ACTIVE', cancelAtPeriodEnd: true },
    });
    await post(pilotApp, u, orgId, 'subscription/reactivate').expect(200);
    await close();

    const c = await migrator.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await c.query(
        `UPDATE advisor.organizations SET purge_after = now() - interval '1 minute' WHERE id = $1`,
        [orgId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    expect(await purgeClosedOrganizations(pool)).toContain(orgId);
    const left = await withTenant(pool, { orgId }, async ({ client }) => {
      const out: string[] = [];
      for (const t of ['subscriptions', 'invoices', 'payments', 'billing_events']) {
        const { rows } = await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
        if (rows[0]!.n !== '0') out.push(t);
      }
      return out;
    });
    expect(left).toEqual([]);
  });
});
