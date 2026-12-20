import { HttpMetrics, MetricsRegistry, UNMATCHED_ROUTE } from '@advisor/monitoring';
import { Controller, Get, Module, Param } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public } from '../auth/guards';
import { type Harness, startTestApp } from '../test/harness';

@Public()
@Controller('test/metrics/items')
class ItemsController {
  @Get(':itemId')
  get(@Param('itemId') itemId: string) {
    return { itemId };
  }
}

@Module({ controllers: [ItemsController] })
class ItemsModule {}

const ORG = '0193f5a2-7c1e-7b3a-9f00-1234567890ab';
const registry = new MetricsRegistry();
let h: Harness;
const http = () => request(h.app.getHttpServer());

beforeAll(async () => {
  h = await startTestApp({
    extraModules: [{ module: ItemsModule }],
    httpMetrics: new HttpMetrics(registry),
  });
});
afterAll(async () => {
  await h.app.close();
});

describe('métricas HTTP da API (E01-24)', () => {
  it('rótulo é o modelo da rota, nunca o id da URL', async () => {
    await http().get('/test/metrics/items/abc').expect(200);
    await http().get('/test/metrics/items/def').expect(200);
    const text = registry.render();
    expect(text).toContain(
      'advisor_http_requests_total{method="GET",route="/test/metrics/items/:itemId",status="200"} 2',
    );
    expect(text).not.toContain('/abc');
    expect(text).not.toContain('/def');
  });

  it('rota protegida sem sessão: status 401 com o modelo da rota, sem o orgId', async () => {
    await http().get(`/api/v1/orgs/${ORG}/members`).expect(401);
    const text = registry.render();
    expect(text).toContain(
      'advisor_http_requests_total{method="GET",route="/api/v1/orgs/:orgId/members",status="401"} 1',
    );
    expect(text).not.toContain(ORG);
  });

  it('caminho inexistente cai num rótulo único', async () => {
    await http().get(`/nao-existe/${ORG}`).expect(404);
    await http().get('/outra/coisa').expect(404);
    const text = registry.render();
    expect(text).toContain(
      `advisor_http_requests_total{method="GET",route="${UNMATCHED_ROUTE}",status="404"} 2`,
    );
    expect(text).not.toContain('/nao-existe');
  });

  it('latência registrada por classe de status', async () => {
    await http().get('/health/live').expect(200);
    expect(registry.render()).toMatch(
      /advisor_http_request_duration_seconds_count\{method="GET",route="\/health\/live",status_class="2xx"\} 1/,
    );
  });
});
