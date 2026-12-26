import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startTestApp } from '../test/harness';

let h: Harness;
const http = () => request(h.app.getHttpServer());
const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const INST = '0193f6c2-0000-7000-8000-000000000001';

beforeAll(async () => {
  h = await startTestApp();
});
afterAll(async () => {
  await h.app.close();
});

describe('/api/v1/orgs/:orgId/instances — sem sessão (E10-03)', () => {
  it('lista, detalhe, dashboard e laudo exigem autenticação (401 problem+json)', async () => {
    for (const path of [
      '',
      `/${INST}`,
      `/${INST}/dashboard`,
      `/${INST}/dashboard?range=24h`,
      `/${INST}/blocking`,
      `/${INST}/query-texts`,
      `/${INST}/report`,
      `/${INST}/report?range=30d`,
    ]) {
      const res = await http().get(`/api/v1/orgs/${ORG}/instances${path}`).expect(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });

  it('onboarding e painel global exigem autenticação (401 problem+json)', async () => {
    for (const path of ['/onboarding', '/dashboard', '/dashboard?range=1h']) {
      const res = await http().get(`/api/v1/orgs/${ORG}${path}`).expect(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });

  it('últimas coletas e histórico exigem autenticação (401 problem+json)', async () => {
    for (const path of [
      `/latest-data?targetId=${INST}`,
      `/latest-data/history?targetId=${INST}&metric=db_up`,
    ]) {
      const res = await http().get(`/api/v1/orgs/${ORG}${path}`).expect(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });

  it('nenhuma rota de métricas do VictoriaMetrics é exposta pela API', async () => {
    for (const path of ['/api/v1/export', '/api/v1/query', '/api/v1/query_range']) {
      await http().get(path).expect(404);
    }
  });
});
