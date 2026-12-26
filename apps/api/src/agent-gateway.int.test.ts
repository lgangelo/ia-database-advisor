/**
 * Sprint 3 — Agent Gateway ponta a ponta: HTTP real + PostgreSQL real (advisor_app, sem BYPASSRLS).
 * Pré-cadastro → comando com token de uso único → enrollment → heartbeat assinado → config remota
 * → ingestão (com escrita capturada) → revogação. E o isolamento entre organizações em cada passo.
 */
import { randomBytes } from 'node:crypto';
import { sha256Hex, signAgentRequest } from '@advisor/agents';
import type { EmailJob } from '@advisor/contracts';
import { FixedClock, newId } from '@advisor/core';
import { purgeExpiredQueryTexts, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import {
  EntitlementService,
  StaticPolicySource,
  DEFAULT_PILOT_POLICY,
} from '@advisor/entitlements';
import { InstancesService } from '@advisor/instances';
import { MemoryMetricsWriter } from '@advisor/telemetry';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp, unlimitedRateLimitStore } from './test/harness';

const { migrator, app: appPool } = testPools();
const plans = watchPlans(appPool);
const sent: EmailJob[] = [];
const writer = new MemoryMetricsWriter();
let h: Harness;
const http = () => request(h.app.getHttpServer());

interface Session {
  cookie: string;
  csrf: string;
}
const headers = (s: Session) => ({ Cookie: s.cookie, 'X-CSRF-Token': s.csrf });
const lastLink = () =>
  new URLSearchParams(
    new URL(sent.findLast((j) => j.data.verificationUrl)!.data.verificationUrl!).hash.slice(1),
  ).get('token')!;

async function signUp(email: string): Promise<Session> {
  await http()
    .post('/api/v1/auth/register')
    .send({ email, password: 'senha-muito-segura', name: email })
    .expect(202);
  await http().post('/api/v1/auth/verify-email').send({ token: lastLink() }).expect(204);
  const res = await http()
    .post('/api/v1/auth/login')
    .send({ email, password: 'senha-muito-segura' })
    .expect(200);
  const raw = res.headers['set-cookie'] as unknown as string[];
  const pick = (n: string) => raw.find((c) => c.startsWith(`${n}=`))!.split(';')[0]!;
  return {
    cookie: [pick('__Host-adv_access'), pick('__Host-adv_csrf')].join('; '),
    csrf: pick('__Host-adv_csrf').split('=')[1]!,
  };
}

async function createOrg(s: Session, name: string): Promise<string> {
  const res = await http().post('/api/v1/orgs').set(headers(s)).send({ name }).expect(201);
  return res.body.organization.id;
}

interface Credential {
  agentId: string;
  secret: string;
}

/** Requisição assinada como o agente Go faria (T-31). */
function signed(
  cred: Credential,
  method: 'get' | 'post',
  path: string,
  body?: unknown,
  nonce?: string,
) {
  const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(h.clock.now().getTime() / 1000));
  const n = nonce ?? randomBytes(16).toString('base64url');
  const signature = signAgentRequest(cred.secret, {
    method,
    target: path,
    timestamp,
    nonce: n,
    bodySha256Hex: sha256Hex(bytes),
  });
  const client = http();
  const req = (method === 'get' ? client.get(path) : client.post(path))
    .set('Authorization', `Agent ${cred.agentId}.${signature}`)
    .set('X-Agent-Timestamp', timestamp)
    .set('X-Agent-Nonce', n);
  return body === undefined
    ? req
    : req.set('Content-Type', 'application/json').send(bytes.toString());
}

const enrollBody = (token: string) => ({
  schemaVersion: 1,
  enrollmentToken: token,
  agent: { hostname: 'db-erp-01', os: 'linux', arch: 'amd64', version: '0.1.0' },
});

const heartbeatBody = {
  schemaVersion: 1,
  agentVersion: '0.1.0',
  hostname: 'db-erp-01',
  uptimeSeconds: 42,
  configVersion: null,
  buffer: { bytes: 0, oldestAt: null, droppedBatches: 0 },
  collectors: [],
};

function telemetry(instanceRef: string, batchId = newId()) {
  return {
    schemaVersion: 1,
    batchId,
    sentAt: h.clock.now().toISOString(),
    agentVersion: '0.1.0',
    items: [
      {
        instanceRef,
        collector: 'sqlserver.sessions',
        collectedAt: new Date(h.clock.now().getTime() - 5000).toISOString().replace(/\.\d+Z$/, 'Z'),
        metrics: [
          {
            name: 'db_active_sessions',
            type: 'gauge',
            value: 7,
            unit: 'sessions',
            labels: { database: 'erp' },
          },
        ],
      },
    ],
  };
}

let ownerA: Session, ownerB: Session;
let orgA: string, orgB: string;

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  h = await startTestApp({
    pool: plans.pool,
    clock: new FixedClock(new Date()),
    rateLimitStore: unlimitedRateLimitStore,
    emailOutbox: { enqueue: async (j) => void sent.push(j) },
    metricsWriter: writer,
  });
  ownerA = await signUp('gw-owner-a@exemplo.test');
  ownerB = await signUp('gw-owner-b@exemplo.test');
  orgA = await createOrg(ownerA, 'Gateway A');
  orgB = await createOrg(ownerB, 'Gateway B');
}, 60_000);

afterAll(async () => {
  await h?.app.close();
  await appPool.end();
  await migrator.end();
});

async function preRegister(s: Session, orgId: string, name: string) {
  const agent = await http()
    .post(`/api/v1/orgs/${orgId}/agents`)
    .set(headers(s))
    .send({ name, os: 'linux' })
    .expect(201);
  expect(agent.body.status).toBe('pending_install');
  const enrollment = await http()
    .post(`/api/v1/orgs/${orgId}/agents/${agent.body.id}/enrollments`)
    .set(headers(s))
    .expect(201);
  return { agentId: agent.body.id as string, enrollment: enrollment.body };
}

async function enroll(token: string): Promise<Credential> {
  const res = await http()
    .post('/agent/v1/enroll')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify(enrollBody(token)))
    .expect(201);
  return { agentId: res.body.agentId, secret: res.body.credential.secret };
}

describe('Agent Gateway — fluxo completo', () => {
  let cred: Credential;
  let instanceId: string;

  it('pré-cadastro gera o comando com token de uso único e aviso honesto do instalador', async () => {
    const { agentId, enrollment } = await preRegister(ownerA, orgA, 'Servidor ERP');
    expect(enrollment.enrollmentToken).toMatch(/^aet_/);
    expect(enrollment.installCommands.linux).toContain(`--token ${enrollment.enrollmentToken}`);
    expect(enrollment.installCommands.windows).toContain(`-Token ${enrollment.enrollmentToken}`);
    expect(enrollment.installer.available).toBe(false);
    expect(enrollment.installer.platforms.linux.available).toBe(false);
    expect(enrollment.installer.platforms.windows.available).toBe(false);

    // Gerar novo comando revoga o anterior.
    const again = await http()
      .post(`/api/v1/orgs/${orgA}/agents/${agentId}/enrollments`)
      .set(headers(ownerA))
      .expect(201);
    await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(enrollBody(enrollment.enrollmentToken)))
      .expect(401);

    cred = await enroll(again.body.enrollmentToken);
    expect(cred.agentId).toBe(agentId);

    const audit = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs`)
      .set(headers(ownerA))
      .expect(200);
    const actions = audit.body.items.map((i: { action: string }) => i.action);
    expect(actions).toEqual(expect.arrayContaining(['agent.created', 'agent.enrolled']));
    // Nem o token nem o segredo vão para a auditoria ou para o log.
    const dump = JSON.stringify(audit.body) + JSON.stringify(h.logs);
    expect(dump).not.toContain(cred.secret);
    expect(dump).not.toContain(again.body.enrollmentToken);
  });

  it('o segredo fica cifrado no banco (nem em claro, nem em hash simples)', async () => {
    const { rows } = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query<{ secret_ciphertext: Buffer }>(
        'SELECT secret_ciphertext FROM agent_credentials',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.secret_ciphertext.toString('utf8')).not.toContain(cred.secret);
  });

  it('heartbeat assinado deixa o agente online', async () => {
    const res = await signed(cred, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(200);
    expect(res.body.configVersion).toMatch(/^[a-f0-9]{32}$/);
    const agent = await http()
      .get(`/api/v1/orgs/${orgA}/agents/${cred.agentId}`)
      .set(headers(ownerA))
      .expect(200);
    expect(agent.body).toMatchObject({
      status: 'online',
      hostname: 'db-erp-01',
      agentVersion: '0.1.0',
    });
    expect(agent.body.heartbeat.uptimeSeconds).toBe(42);
  });

  it('anti-replay: o mesmo nonce não vale duas vezes; corpo adulterado não confere', async () => {
    const nonce = randomBytes(16).toString('base64url');
    await signed(cred, 'post', '/agent/v1/heartbeat', heartbeatBody, nonce).expect(200);
    const replay = await signed(cred, 'post', '/agent/v1/heartbeat', heartbeatBody, nonce).expect(
      401,
    );
    expect(replay.body.code).toBe('AGENT_REPLAY');

    const timestamp = String(Math.floor(h.clock.now().getTime() / 1000));
    const n = randomBytes(16).toString('base64url');
    const sig = signAgentRequest(cred.secret, {
      method: 'POST',
      target: '/agent/v1/heartbeat',
      timestamp,
      nonce: n,
      bodySha256Hex: sha256Hex(Buffer.from(JSON.stringify(heartbeatBody))),
    });
    const tampered = await http()
      .post('/agent/v1/heartbeat')
      .set('Authorization', `Agent ${cred.agentId}.${sig}`)
      .set('X-Agent-Timestamp', timestamp)
      .set('X-Agent-Nonce', n)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ ...heartbeatBody, uptimeSeconds: 999 }))
      .expect(401);
    expect(tampered.body.code).toBe('AGENT_UNAUTHENTICATED');
  });

  it('config remota: banco cadastrado aparece com intervalo limitado; ETag → 304', async () => {
    const before = await signed(cred, 'get', '/agent/v1/config').expect(200);
    expect(before.body.instances).toEqual([]);
    const inst = await http()
      .post(`/api/v1/orgs/${orgA}/agents/${cred.agentId}/instances`)
      .set(headers(ownerA))
      .send({
        name: 'ERP produção',
        engine: 'sqlserver',
        environment: 'production',
        collectionIntervalSeconds: 15,
      })
      .expect(201);
    instanceId = inst.body.id;
    const after = await signed(cred, 'get', '/agent/v1/config').expect(200);
    expect(after.body.configVersion).not.toBe(before.body.configVersion);
    expect(after.body.instances).toEqual([
      {
        instanceRef: instanceId,
        name: 'ERP produção',
        engine: 'sqlserver',
        collectionIntervalSeconds: 15,
      },
    ]);
    expect(after.body.blockingSessions).toEqual({ enabled: true });
    expect(after.headers.etag).toBe(`"${after.body.configVersion}"`);
    await signed(cred, 'get', '/agent/v1/config')
      .set('If-None-Match', String(after.headers.etag))
      .expect(304);
  });

  it('telemetria: rótulos injetados, idempotente, gzip aceito', async () => {
    const batch = telemetry(instanceId);
    const res = await signed(cred, 'post', '/agent/v1/telemetry', batch).expect(202);
    expect(res.body).toMatchObject({ duplicate: false, samples: 1, droppedSamples: 0 });
    expect(writer.written.at(-1)!.metric).toMatchObject({
      __name__: 'db_active_sessions',
      organization_id: orgA,
      agent_id: cred.agentId,
      instance_id: instanceId,
      engine: 'sqlserver',
      environment: 'production',
      collector: 'sqlserver.sessions',
      database: 'erp',
    });
    const dup = await signed(cred, 'post', '/agent/v1/telemetry', batch).expect(202);
    expect(dup.body.duplicate).toBe(true);
    expect(writer.written).toHaveLength(1);
  });

  it('revogado: a credencial para de valer na hora (401 AGENT_REVOKED)', async () => {
    const { agentId, enrollment } = await preRegister(ownerA, orgA, 'Servidor temporário');
    const temp = await enroll(enrollment.enrollmentToken);
    await signed(temp, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(200);
    await http()
      .post(`/api/v1/orgs/${orgA}/agents/${agentId}/revoke`)
      .set(headers(ownerA))
      .expect(200);
    const res = await signed(temp, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(401);
    expect(res.body.code).toBe('AGENT_REVOKED');
    await http()
      .post(`/api/v1/orgs/${orgA}/agents/${agentId}/enrollments`)
      .set(headers(ownerA))
      .expect(409);
  });

  it('banco novo nunca fica em agente revogado, mesmo sem a checagem do controller (corrida)', async () => {
    const { agentId } = await preRegister(ownerA, orgA, 'Servidor corrida');
    await http()
      .post(`/api/v1/orgs/${orgA}/agents/${agentId}/revoke`)
      .set(headers(ownerA))
      .expect(200);
    // O serviço chamado direto representa a requisição que passou pela checagem do controller
    // antes da revogação: a transação do cadastro precisa recusar sozinha.
    const instances = new InstancesService({
      pool: plans.pool,
      entitlements: new EntitlementService(new StaticPolicySource(DEFAULT_PILOT_POLICY)),
    });
    const { rows } = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query<{ created_by: string }>('SELECT created_by FROM agents WHERE id = $1', [
        agentId,
      ]),
    );
    const actor = { orgId: orgA, userId: rows[0]!.created_by };
    const input = { name: 'Banco órfão', engine: 'postgresql', environment: 'other' } as const;
    await expect(instances.create(actor, agentId, input)).rejects.toMatchObject({
      code: 'AGENT_REVOKED',
    });
    await expect(instances.create(actor, newId(), input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('token reutilizado: recusa, alerta na auditoria e revoga a credencial do primeiro uso', async () => {
    const { agentId, enrollment } = await preRegister(ownerA, orgA, 'Servidor do token vazado');
    const first = await enroll(enrollment.enrollmentToken);
    await signed(first, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(200);

    const reuse = await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(enrollBody(enrollment.enrollmentToken)))
      .expect(401);
    expect(reuse.body.code).toBe('AGENT_ENROLLMENT_INVALID');

    // Quem usou o token primeiro pode ter sido o invasor: a credencial dele para na hora.
    const res = await signed(first, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(401);
    expect(res.body.code).toBe('AGENT_REVOKED');
    const { rows } = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
      client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM agent_credentials WHERE agent_id = $1',
        [agentId],
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revoked_at).not.toBeNull();

    const audit = await http()
      .get(`/api/v1/orgs/${orgA}/audit-logs`)
      .set(headers(ownerA))
      .expect(200);
    const alert = audit.body.items.find(
      (i: { action: string; targetId: string }) =>
        i.action === 'agent.enrollment_reused' && i.targetId === agentId,
    );
    expect(alert?.metadata).toMatchObject({ alert: 'security', credentialRevoked: true });
    const dump = JSON.stringify(audit.body) + JSON.stringify(h.logs);
    expect(dump).not.toContain(first.secret);
    expect(dump).not.toContain(enrollment.enrollmentToken);

    // O agente não é revogado: um comando novo reinstala com credencial nova.
    const again = await http()
      .post(`/api/v1/orgs/${orgA}/agents/${agentId}/enrollments`)
      .set(headers(ownerA))
      .expect(201);
    const second = await enroll(again.body.enrollmentToken);
    await signed(second, 'post', '/agent/v1/heartbeat', heartbeatBody).expect(200);
  });

  describe('isolamento entre organizações (aplicação + RLS + VictoriaMetrics)', () => {
    let credB: Credential;
    let instanceB: string;

    beforeAll(async () => {
      const { enrollment } = await preRegister(ownerB, orgB, 'Servidor B');
      credB = await enroll(enrollment.enrollmentToken);
      const inst = await http()
        .post(`/api/v1/orgs/${orgB}/agents/${credB.agentId}/instances`)
        .set(headers(ownerB))
        .send({ name: 'Banco B', engine: 'sqlserver', environment: 'production' })
        .expect(201);
      instanceB = inst.body.id;
    });

    it('owner de B não enxerga nem mexe em nada dos agentes de A (sempre 404)', async () => {
      const id = cred.agentId;
      for (const [method, path, body] of [
        ['get', `/api/v1/orgs/${orgA}/agents`],
        ['post', `/api/v1/orgs/${orgA}/agents`, { name: 'Intruso', os: 'linux' }],
        ['get', `/api/v1/orgs/${orgA}/agents/${id}`],
        ['post', `/api/v1/orgs/${orgA}/agents/${id}/enrollments`],
        ['post', `/api/v1/orgs/${orgA}/agents/${id}/revoke`],
        ['get', `/api/v1/orgs/${orgA}/agents/${id}/instances`],
        [
          'post',
          `/api/v1/orgs/${orgA}/agents/${id}/instances`,
          { name: 'X1', engine: 'oracle', environment: 'other' },
        ],
        // Agente de A pela URL da organização B: também não existe.
        ['get', `/api/v1/orgs/${orgB}/agents/${id}`],
        ['post', `/api/v1/orgs/${orgB}/agents/${id}/revoke`],
        [
          'post',
          `/api/v1/orgs/${orgB}/agents/${id}/instances`,
          { name: 'X2', engine: 'oracle', environment: 'other' },
        ],
      ] as [string, string, object?][]) {
        const req = (http() as unknown as Record<string, (p: string) => request.Test>)[method]!(
          path,
        ).set(headers(ownerB));
        const res = await (body ? req.send(body) : req);
        expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
      }
    });

    it('agente de A não grava em banco de B; rótulo de organização forjado é recusado', async () => {
      const cross = await signed(cred, 'post', '/agent/v1/telemetry', telemetry(instanceB)).expect(
        422,
      );
      expect(cross.body.code).toBe('TELEMETRY_UNKNOWN_INSTANCE');
      const forged = telemetry(instanceId);
      (forged.items[0]!.metrics[0]!.labels as Record<string, string>).organization_id = orgB;
      const res = await signed(cred, 'post', '/agent/v1/telemetry', forged).expect(422);
      expect(res.body.code).toBe('TELEMETRY_INVALID');
      expect(writer.written.every((s) => s.metric.organization_id !== orgB)).toBe(true);
    });

    it('lote de B leva o rótulo de B (organização vem da assinatura, não do corpo)', async () => {
      await signed(credB, 'post', '/agent/v1/telemetry', telemetry(instanceB)).expect(202);
      expect(writer.written.at(-1)!.metric).toMatchObject({
        organization_id: orgB,
        instance_id: instanceB,
      });
    });

    it('assinatura de A com o agentId de B não autentica', async () => {
      const res = await signed(
        { agentId: credB.agentId, secret: cred.secret },
        'get',
        '/agent/v1/config',
      ).expect(401);
      expect(res.body.code).toBe('AGENT_UNAUTHENTICATED');
    });

    it('RLS: contexto de agente só enxerga o próprio agente e a própria credencial', async () => {
      const seen = await withTenant(appPool, { agentId: cred.agentId }, async ({ client }) => ({
        agents: (await client.query('SELECT id FROM agents')).rows.map((r) => r.id),
        creds: (await client.query('SELECT agent_id FROM agent_credentials')).rows.length,
        instances: (await client.query('SELECT id FROM database_instances')).rows.length,
        batches: (await client.query('SELECT batch_id FROM ingestion_batches')).rows.length,
        tokens: (await client.query('SELECT id FROM agent_enrollment_tokens')).rows.length,
      }));
      expect(seen).toEqual({
        agents: [cred.agentId],
        creds: 1,
        instances: 0,
        batches: 0,
        tokens: 0,
      });
    });

    it('RLS: sem contexto nada aparece; org A não lê recibos nem bancos de B', async () => {
      for (const t of [
        'agents',
        'agent_credentials',
        'agent_enrollment_tokens',
        'database_instances',
        'ingestion_batches',
      ]) {
        const { rows } = await appPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
        expect(Number(rows[0]!.n), t).toBe(0);
      }
      const fromA = await withTenant(appPool, { orgId: orgA }, ({ client }) =>
        client.query('SELECT id FROM database_instances WHERE id = $1', [instanceB]),
      );
      expect(fromA.rows).toEqual([]);
    });

    it('FK composta: banco de A não pode apontar para agente de B, nem por SQL direto', async () => {
      await expect(
        withTenant(appPool, { orgId: orgA }, async ({ client }) => {
          const { rows } = await client.query<{ created_by: string }>(
            'SELECT created_by FROM agents LIMIT 1',
          );
          await client.query(
            `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
             VALUES ($1, $2, $3, 'Cruzado', 'oracle', 'other', $4)`,
            [newId(), orgA, credB.agentId, rows[0]!.created_by],
          );
        }),
      ).rejects.toMatchObject({ code: '23503' });
    });

    describe('quem causa o bloqueio (T-123)', () => {
      const at = (secondsAgo: number) =>
        new Date(h.clock.now().getTime() - secondsAgo * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
      const withBlocking = (
        instanceRef: string,
        secondsAgo: number,
        user: string,
        item = instanceRef,
      ) => ({
        ...telemetry(item),
        blocking: [
          {
            instanceRef,
            collectedAt: at(secondsAgo),
            sessions: [
              {
                sessionId: '4242',
                user,
                program: 'Fechamento "mensal" <b>',
                transactionOpenMs: 540_000,
                idleInTransaction: true,
                blockedCount: 4,
              },
            ],
          },
        ],
      });
      const url = (org: string, id: string) => `/api/v1/orgs/${org}/instances/${id}/blocking`;
      const rowsOf = async (org: string, id: string) =>
        (
          await withTenant(appPool, { orgId: org }, ({ client }) =>
            client.query('SELECT instance_id FROM blocking_snapshots WHERE instance_id = $1', [id]),
          )
        ).rows.length;

      it('guarda só a foto mais nova; lote atrasado não a substitui', async () => {
        const empty = await http().get(url(orgA, instanceId)).set(headers(ownerA)).expect(200);
        expect(empty.body).toEqual({ snapshot: null });
        await signed(
          cred,
          'post',
          '/agent/v1/telemetry',
          withBlocking(instanceId, 60, 'app_a'),
        ).expect(202);
        await signed(
          cred,
          'post',
          '/agent/v1/telemetry',
          withBlocking(instanceId, 30, 'app_novo'),
        ).expect(202);
        await signed(
          cred,
          'post',
          '/agent/v1/telemetry',
          withBlocking(instanceId, 300, 'app_velho'),
        ).expect(202);
        const res = await http().get(url(orgA, instanceId)).set(headers(ownerA)).expect(200);
        expect(Date.parse(res.body.snapshot.collectedAt)).toBe(Date.parse(at(30)));
        expect(res.body.snapshot.sessions).toEqual(
          withBlocking(instanceId, 30, 'app_novo').blocking[0]!.sessions,
        );
        expect(await rowsOf(orgA, instanceId)).toBe(1);
      });

      it('uma organização não lê nem grava a foto da outra (API, ingestão e RLS)', async () => {
        await http().get(url(orgA, instanceId)).set(headers(ownerB)).expect(404);
        await http().get(url(orgB, instanceId)).set(headers(ownerB)).expect(404);
        const cross = await signed(
          cred,
          'post',
          '/agent/v1/telemetry',
          withBlocking(instanceB, 5, 'invasor', instanceId),
        ).expect(422);
        expect(cross.body.code).toBe('TELEMETRY_UNKNOWN_INSTANCE');
        const none = await http().get(url(orgB, instanceB)).set(headers(ownerB)).expect(200);
        expect(none.body).toEqual({ snapshot: null });
        expect(await rowsOf(orgB, instanceId)).toBe(0);
        const { rows } = await appPool.query<{ n: string }>(
          'SELECT count(*) AS n FROM blocking_snapshots',
        );
        expect(Number(rows[0]!.n)).toBe(0);
        await expect(
          withTenant(appPool, { orgId: orgB }, ({ client }) =>
            client.query(
              `INSERT INTO blocking_snapshots (instance_id, organization_id, collected_at, sessions)
               VALUES ($1, $2, now(), '[]')`,
              [instanceB, orgA],
            ),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      });

      it('some com o banco removido, e um lote atrasado não a recria', async () => {
        const inst = await http()
          .post(`/api/v1/orgs/${orgA}/agents/${cred.agentId}/instances`)
          .set(headers(ownerA))
          .send({ name: 'Banco que sai', engine: 'sqlserver', environment: 'staging' })
          .expect(201);
        const id = inst.body.id as string;
        await signed(cred, 'post', '/agent/v1/telemetry', withBlocking(id, 20, 'app')).expect(202);
        expect(await rowsOf(orgA, id)).toBe(1);
        await http()
          .delete(`/api/v1/orgs/${orgA}/instances/${id}`)
          .set(headers(ownerA))
          .expect(204);
        expect(await rowsOf(orgA, id)).toBe(0);
        await signed(cred, 'post', '/agent/v1/telemetry', withBlocking(id, 5, 'app')).expect(202);
        expect(await rowsOf(orgA, id)).toBe(0);
        await http().get(url(orgA, id)).set(headers(ownerA)).expect(404);
      });
    });

    describe('texto das consultas: consentimento (D-25, T-176)', () => {
      const url = (org: string, id: string) => `/api/v1/orgs/${org}/instances/${id}/query-texts`;
      const at = (secondsAgo: number) =>
        new Date(h.clock.now().getTime() - secondsAgo * 1000).toISOString();
      const beat = (list?: { instanceRef: string; consentId: string; enabledAt: string }[]) =>
        signed(cred, 'post', '/agent/v1/heartbeat', {
          ...heartbeatBody,
          ...(list ? { queryTextConsents: list } : {}),
        }).expect(200);
      const status = async () =>
        (await http().get(url(orgA, instanceId)).set(headers(ownerA)).expect(200)).body;
      const configOf = async () =>
        (await signed(cred, 'get', '/agent/v1/config').expect(200)).body.instances.find(
          (i: { instanceRef: string }) => i.instanceRef === instanceId,
        ).queryText;
      const saveText = () =>
        withTenant(appPool, { orgId: orgA }, ({ client }) =>
          client.query(
            `INSERT INTO query_texts (instance_id, organization_id, database_name, query_id, sql_text)
             VALUES ($1, $2, 'erp', '0x00000000000000AA', 'SELECT nome FROM clientes WHERE id = ?')`,
            [instanceId, orgA],
          ),
        );
      const textsOf = async () =>
        (
          await withTenant(appPool, { orgId: orgA }, ({ client }) =>
            client.query('SELECT query_id FROM query_texts WHERE instance_id = $1', [instanceId]),
          )
        ).rows.length;
      const first = newId();

      it('desligado por padrão; não há rota que ligue', async () => {
        expect(await status()).toEqual({
          enabled: false,
          enabledAt: null,
          disabledAt: null,
          items: [],
        });
        expect(await configOf()).toBeUndefined();
        for (const method of ['post', 'put', 'patch'] as const) {
          await http()[method](url(orgA, instanceId)).set(headers(ownerA)).send({}).expect(404);
        }
      });

      it('o heartbeat do agente liga; a config reconhece o mesmo id; banco de B é ignorado', async () => {
        await beat([
          { instanceRef: instanceId, consentId: first, enabledAt: at(60) },
          { instanceRef: instanceB, consentId: newId(), enabledAt: at(60) },
        ]);
        expect((await status()).enabled).toBe(true);
        expect(await configOf()).toEqual({ acceptedConsentId: first, revokedConsentId: null });
        const b = await http().get(url(orgB, instanceB)).set(headers(ownerB)).expect(200);
        expect(b.body.enabled).toBe(false);
        await beat(); // agente que não informa nada: nada muda
        expect((await status()).enabled).toBe(true);
      });

      it('outra organização não vê nem desliga (API e RLS)', async () => {
        await saveText();
        const ids = '?ids=0x00000000000000AA';
        const mine = await http()
          .get(url(orgA, instanceId) + ids)
          .set(headers(ownerA))
          .expect(200);
        expect(mine.body.items).toHaveLength(1);
        for (const org of [orgA, orgB]) {
          await http()
            .get(url(org, instanceId) + ids)
            .set(headers(ownerB))
            .expect(404);
          await http().delete(url(org, instanceId)).set(headers(ownerB)).expect(404);
        }
        for (const t of ['query_texts', 'query_text_consents']) {
          const none = await appPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
          expect(Number(none.rows[0]!.n), t).toBe(0);
          const fromB = await withTenant(appPool, { orgId: orgB }, ({ client }) =>
            client.query(`DELETE FROM ${t} WHERE instance_id = $1`, [instanceId]),
          );
          expect(fromB.rowCount, t).toBe(0);
        }
        await expect(
          withTenant(appPool, { orgId: orgB }, ({ client }) =>
            client.query(
              `INSERT INTO query_text_consents (instance_id, organization_id, consent_id, enabled_at)
               VALUES ($1, $2, $1, now())`,
              [instanceB, orgA],
            ),
          ),
        ).rejects.toMatchObject({ code: '42501' });
        expect(await textsOf()).toBe(1);
      });

      it('o lote de textos é conferido: valor não entra, e só vale a autorização em vigor', async () => {
        const send = (over = {}, texts: unknown[] = []) =>
          signed(cred, 'post', '/agent/v1/telemetry', {
            ...telemetry(instanceId),
            batchId: newId(),
            items: [],
            queryTexts: [{ instanceRef: instanceId, consentId: first, texts, ...over }],
          });
        const t = (queryId: string, text: string | null) => ({ database: 'erp', queryId, text });
        const before = await textsOf();
        await send({ consentId: newId() }, [t('0xA1', 'SELECT nome FROM pedidos')]).expect(202);
        expect(await textsOf()).toBe(before);
        await send({ instanceRef: instanceB }, [t('0xA1', null)]).expect(422);
        await send({}, [
          t('0xA1', 'SELECT nome FROM pedidos WHERE id = ?'),
          t('0xA2', "SELECT nome FROM pedidos WHERE nome = 'Zulmira'"),
        ]).expect(202);
        const got = await http()
          .get(`${url(orgA, instanceId)}?ids=0xA1,0xA2`)
          .set(headers(ownerA))
          .expect(200);
        expect(
          got.body.items.map((i: { queryId: string; text: string | null }) => [i.queryId, i.text]),
        ).toEqual([
          ['0xA1', 'SELECT nome FROM pedidos WHERE id = ?'],
          ['0xA2', null],
        ]);

        // Prazo: some o que não aparece há mais de 30 dias; o resto fica.
        await withTenant(appPool, { orgId: orgA }, ({ client }) =>
          client.query(
            `UPDATE query_texts
                SET last_seen_at = now() - make_interval(days => CASE query_id WHEN '0xA2' THEN 31 ELSE 0 END)
              WHERE instance_id = $1`,
            [instanceId],
          ),
        );
        expect(await purgeExpiredQueryTexts(appPool, 30)).toBe(1);
        expect(await textsOf()).toBe(before + 1);
      });

      it('desligar no app apaga os textos, revoga o id e não volta com o mesmo id', async () => {
        await http().delete(url(orgA, instanceId)).set(headers(ownerA)).expect(204);
        expect(await textsOf()).toBe(0);
        expect((await status()).disabledAt).not.toBeNull();
        expect(await configOf()).toEqual({ acceptedConsentId: null, revokedConsentId: first });
        await beat([{ instanceRef: instanceId, consentId: first, enabledAt: at(60) }]);
        expect((await status()).enabled).toBe(false);
      });

      it('só um comando novo no servidor religa; desligar lá também apaga, e tudo é auditado', async () => {
        await beat([{ instanceRef: instanceId, consentId: newId(), enabledAt: at(0) }]);
        expect((await status()).enabled).toBe(true);
        await saveText();
        await beat([]);
        expect((await status()).enabled).toBe(false);
        expect(await textsOf()).toBe(0);
        const audit = await http()
          .get(`/api/v1/orgs/${orgA}/audit-logs`)
          .set(headers(ownerA))
          .expect(200);
        const seen = audit.body.items
          .filter((i: { action: string }) => i.action.startsWith('instance.query_text_'))
          .map((i: { action: string; actorType: string }) => `${i.action} ${i.actorType}`)
          .sort();
        expect(seen).toEqual([
          'instance.query_text_disabled agent',
          'instance.query_text_disabled user',
          'instance.query_text_enabled agent',
          'instance.query_text_enabled agent',
        ]);
        expect(JSON.stringify(audit.body)).not.toContain('FROM clientes');
      });
    });
  });
});

// Fica por último: cobra o plano de tudo o que os testes acima executaram.
describe('desempenho', () => {
  it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
    expect(plans.seen()).toBeGreaterThan(30);
    expect(await plans.unindexed()).toEqual([]);
  });
});
