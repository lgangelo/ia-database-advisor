import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp } from '../test/harness';

let h: Harness;
const http = () => request(h.app.getHttpServer());
const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const FINDING = '0193f6c2-0000-7000-8000-000000000001';

beforeAll(async () => {
  h = await startTestApp();
});
afterAll(async () => {
  await h.app.close();
});

describe('/api/v1/orgs/:orgId/findings — sem sessão', () => {
  it('toda rota exige autenticação (401), inclusive a mudança de status', async () => {
    for (const path of ['', '/counts', `/${FINDING}`]) {
      const res = await http().get(`/api/v1/orgs/${ORG}/findings${path}`).expect(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
    const res = await http()
      .post(`/api/v1/orgs/${ORG}/findings/${FINDING}/status`)
      .send({ status: 'ACKNOWLEDGED' });
    expect([401, 403]).toContain(res.status);
  });
});
