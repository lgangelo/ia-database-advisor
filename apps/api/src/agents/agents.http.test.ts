import { gzipSync } from 'node:zlib';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp } from '../test/harness';
import { RedisNonceStore, RedisSeriesLimiter } from './redis-stores';

let h: Harness;
const http = () => request(h.app.getHttpServer());
const AGENT = '0193f6c2-7a1b-7c3d-8e4f-0123456789ab';
const SIG = 'A'.repeat(43);

beforeAll(async () => {
  h = await startTestApp();
});
afterAll(async () => {
  await h.app.close();
});

const enrollBody = {
  schemaVersion: 1,
  enrollmentToken: `aet_${'Q'.repeat(43)}`,
  agent: { hostname: 'db01', os: 'linux', arch: 'amd64', version: '0.1.0' },
};

describe('/agent/v1 — sem banco (formato, assinatura, limites)', () => {
  it('enroll fora do contrato → 422 com os campos', async () => {
    const res = await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ ...enrollBody, enrollmentToken: 'curto' }))
      .expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors[0].path).toBe('enrollmentToken');
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('corpo que não é JSON → 400; Content-Encoding desconhecido → 400', async () => {
    await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/json')
      .send('{')
      .expect(400);
    await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'br')
      .send('{}')
      .expect(400);
  });

  it('corpo acima de 1 MiB → 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await http()
      .post('/agent/v1/telemetry')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(1024 * 1024 + 10, 0x20))
      .expect(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('bomba de gzip (descomprime além de 8 MiB) → 413', async () => {
    const bomb = gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x20));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const res = await http()
      .post('/agent/v1/enroll')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(bomb);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('sem assinatura → 401 AGENT_UNAUTHENTICATED (nas três rotas assinadas)', async () => {
    for (const [method, path] of [
      ['post', '/agent/v1/heartbeat'],
      ['get', '/agent/v1/config'],
      ['post', '/agent/v1/telemetry'],
    ] as const) {
      const res = await http()[method](path).expect(401);
      expect(res.body.code, path).toBe('AGENT_UNAUTHENTICATED');
    }
  });

  it('cabeçalho malformado ou nonce inválido → 401', async () => {
    const now = String(Math.floor(h.clock.now().getTime() / 1000));
    await http()
      .get('/agent/v1/config')
      .set('Authorization', `Bearer ${SIG}`)
      .set('X-Agent-Timestamp', now)
      .set('X-Agent-Nonce', 'nonce-aleatorio-123')
      .expect(401);
    await http()
      .get('/agent/v1/config')
      .set('Authorization', `Agent ${AGENT}.${SIG}`)
      .set('X-Agent-Timestamp', now)
      .set('X-Agent-Nonce', 'curto')
      .expect(401);
  });

  it('relógio fora de ±5 min → 401 AGENT_CLOCK_SKEW (antes de qualquer consulta ao banco)', async () => {
    const old = String(Math.floor(h.clock.now().getTime() / 1000) - 301);
    const res = await http()
      .get('/agent/v1/config')
      .set('Authorization', `Agent ${AGENT}.${SIG}`)
      .set('X-Agent-Timestamp', old)
      .set('X-Agent-Nonce', 'nonce-aleatorio-123')
      .expect(401);
    expect(res.body.code).toBe('AGENT_CLOCK_SKEW');
  });

  it('a credencial nunca aparece no log de acesso', async () => {
    await http().get('/agent/v1/config').set('Authorization', `Agent ${AGENT}.${SIG}`).expect(401);
    expect(JSON.stringify(h.logs)).not.toContain(SIG);
  });

  it('rotas de agentes do app exigem sessão de usuário', async () => {
    await http().get(`/api/v1/orgs/${AGENT}/agents`).expect(401);
    await http().post(`/api/v1/orgs/${AGENT}/agents`).send({ name: 'x', os: 'linux' }).expect(401);
  });
});

describe('adaptadores Redis do gateway', () => {
  it('nonce: SET NX EX — segundo uso recusado', async () => {
    const seen = new Set<string>();
    const store = new RedisNonceStore({
      set: async (key) => (seen.has(key) ? null : (seen.add(key), 'OK')),
    });
    expect(await store.claim('k', 600)).toBe(true);
    expect(await store.claim('k', 600)).toBe(false);
  });

  it('cardinalidade: conhecidas passam, novas até o limite, TTL renovado', async () => {
    const set = new Set(['a']);
    const expires: number[] = [];
    const limiter = new RedisSeriesLimiter({
      smismember: async (_k, ...m) => m.map((x) => (set.has(x) ? 1 : 0)),
      scard: async () => set.size,
      sadd: async (_k, ...m) => {
        m.forEach((x) => set.add(x));
        return m.length;
      },
      expire: async (_k, s) => (expires.push(s), 1),
    });
    const admitted = await limiter.admit('escopo', ['a', 'b', 'c'], 2);
    expect([...admitted].sort()).toEqual(['a', 'b']);
    expect(expires).toEqual([26 * 3600]);
  });
});
