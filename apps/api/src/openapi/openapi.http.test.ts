import {
  agentEnrollRequestSchema,
  createAgentRequestSchema,
  listFindingsQuerySchema,
} from '@advisor/contracts';
import { Controller, Get } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { API_CONTROLLERS } from '../app';
import { type Harness, startTestApp } from '../test/harness';
import { buildOpenApiDocument, discoverRoutes } from './document';
import { OPERATION_DOCS } from './operations';

type Doc = {
  openapi: string;
  paths: Record<string, Record<string, Record<string, unknown>>>;
};

/** Rotas que o Express de fato registrou (a verdade do que a API atende). */
function expressRoutes(h: Harness): string[] {
  const inst = h.app.getHttpAdapter().getInstance() as {
    router?: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
  };
  const out: string[] = [];
  for (const layer of inst.router?.stack ?? []) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods))
      out.push(`${m.toUpperCase()} ${layer.route.path}`);
  }
  return out.sort();
}

function documentedRoutes(doc: Doc): string[] {
  return Object.entries(doc.paths)
    .flatMap(([path, ops]) =>
      Object.keys(ops).map((m) => `${m.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`),
    )
    .sort();
}

const schemaOf = (s: z.ZodType) => {
  const j = z.toJSONSchema(s, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' });
  delete (j as Record<string, unknown>).$schema;
  return j;
};

describe('OpenAPI (T-116)', () => {
  let h: Harness;
  let doc: Doc;

  beforeAll(async () => {
    h = await startTestApp();
    const res = await request(h.app.getHttpServer()).get('/api/v1/openapi.json').expect(200);
    doc = res.body as Doc;
  });
  afterAll(async () => {
    await h.app.close();
  });

  it('toda rota registrada no Express está no documento, e nada além delas', () => {
    const routes = expressRoutes(h);
    expect(routes.length).toBeGreaterThan(50);
    expect(documentedRoutes(doc)).toEqual(routes);
  });

  it('nenhuma entrada sobrando em OPERATION_DOCS (rota removida ou renomeada)', () => {
    const declared = new Set(discoverRoutes(API_CONTROLLERS).map((r) => r.key));
    declared.add('GET /api/v1/openapi.json');
    expect(Object.keys(OPERATION_DOCS).filter((k) => !declared.has(k))).toEqual([]);
  });

  it('rota nova sem documentação quebra a geração', () => {
    @Controller('api/v1/rota-nova')
    class Nova {
      @Get()
      get() {
        return {};
      }
    }
    expect(() => buildOpenApiDocument([Nova], { version: 't', serverUrl: 'http://x' })).toThrow(
      /GET \/api\/v1\/rota-nova/,
    );
  });

  it('corpo e query vêm dos mesmos schemas zod que validam a rota', () => {
    const op = doc.paths['/api/v1/orgs/{orgId}/agents']!.post!;
    expect(op.requestBody).toEqual({
      required: true,
      content: { 'application/json': { schema: schemaOf(createAgentRequestSchema) } },
    });
    const enroll = doc.paths['/agent/v1/enroll']!.post!;
    expect(
      (enroll.requestBody as { content: Record<string, { schema: unknown }> }).content[
        'application/json'
      ]!.schema,
    ).toEqual(schemaOf(agentEnrollRequestSchema));
    const list = doc.paths['/api/v1/orgs/{orgId}/findings']!.get!;
    const names = (list.parameters as { name: string; in: string }[])
      .filter((p) => p.in === 'query')
      .map((p) => p.name)
      .sort();
    expect(names).toEqual(Object.keys(listFindingsQuerySchema.shape).sort());
  });

  it('autenticação, CSRF, permissão, status e limite de taxa saem dos decorators', () => {
    const create = doc.paths['/api/v1/orgs/{orgId}/agents']!.post!;
    expect(create.security).toEqual([{ sessionCookie: [], csrfHeader: [] }]);
    expect(create['x-advisor-permission']).toBe('instances.manage');
    expect(create['x-advisor-rate-limit']).toEqual({ limit: 30, windowSec: 3600 });
    expect(Object.keys(create.responses as object)).toContain('201');
    expect(doc.paths['/api/v1/auth/login']!.post!.security).toEqual([]);
    expect(doc.paths['/agent/v1/heartbeat']!.post!.security).toEqual([{ agentHmac: [] }]);
    expect(doc.paths['/agent/v1/enroll']!.post!.security).toEqual([]);
    expect(
      Object.keys(
        doc.paths['/api/v1/orgs/{orgId}/instances/{instanceId}']!.delete!.responses as object,
      ),
    ).toContain('204');
    expect(doc.openapi).toBe('3.1.0');
  });
});

describe('OpenAPI desligado em produção por padrão', () => {
  it('NODE_ENV=production sem OPENAPI_ENABLED → 404; com OPENAPI_ENABLED=true → 200', async () => {
    const prod = {
      NODE_ENV: 'production',
      COOKIE_SECURE: 'true',
      APP_URL: 'https://app.exemplo.test',
      CORS_ORIGINS: 'https://app.exemplo.test',
    };
    const off = await startTestApp({ env: prod });
    await request(off.app.getHttpServer()).get('/api/v1/openapi.json').expect(404);
    await off.app.close();
    const on = await startTestApp({ env: { ...prod, OPENAPI_ENABLED: 'true' } });
    await request(on.app.getHttpServer()).get('/api/v1/openapi.json').expect(200);
    await on.app.close();
  });
});
