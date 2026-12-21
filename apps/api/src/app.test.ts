import { registerRequestSchema } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public } from './auth/guards';
import { RateLimit } from './http/rate-limit';
import { ZodPipe } from './http/zod.pipe';
import { type Harness, startTestApp } from './test/harness';

@Public()
@Controller('test')
class ProbeController {
  @Post('validate')
  validate(@Body(new ZodPipe(registerRequestSchema)) body: unknown) {
    return body;
  }

  @Get('app-error')
  appError() {
    throw new AppError('conflict', 'ORG_SLUG_TAKEN', 'Slug em uso');
  }

  @Get('boom')
  boom() {
    throw new Error('segredo interno');
  }

  @Get('pg-unique')
  pgUnique() {
    // Forma de um erro do pg: `detail`, `where` e parâmetros carregam valores da linha.
    throw Object.assign(
      new Error('duplicate key value violates unique constraint "users_email_key"'),
      {
        code: '23505',
        constraint: 'users_email_key',
        table: 'users',
        detail: 'Key (email)=(vitima@exemplo.com) already exists.',
        where: 'SQL statement "INSERT ... vitima@exemplo.com"',
        parameters: ['vitima@exemplo.com', 'Vítima'],
      },
    );
  }

  @Get('deadlock')
  deadlock() {
    throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
  }

  @Get('limited-v6')
  @RateLimit({ name: 'test-v6', limit: 2, windowSec: 60 })
  limitedV6() {
    return { ok: true };
  }

  @Get('limited')
  @RateLimit({ name: 'test', limit: 2, windowSec: 60 })
  limited() {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

let h: Harness;
const http = () => request(h.app.getHttpServer());

beforeAll(async () => {
  h = await startTestApp({ extraModules: [{ module: ProbeModule }] });
});
afterAll(async () => {
  await h.app.close();
});

describe('health', () => {
  it('live responde 200', async () => {
    await http().get('/health/live').expect(200, { status: 'ok' });
  });

  it('ready responde 200 com dependências de pé', async () => {
    const res = await http().get('/health/ready').expect(200);
    expect(res.body.checks).toEqual({ postgres: 'ok', redis: 'ok' });
  });

  it('ready responde 503 e diz qual dependência caiu', async () => {
    h.state.redisUp = false;
    try {
      const res = await http().get('/health/ready').expect(503);
      expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE');
      expect(res.body.detail).toContain('redis');
      expect(res.body.detail).not.toContain('postgres');
    } finally {
      h.state.redisUp = true;
    }
  });
});

describe('erros em problem+json', () => {
  it('rota inexistente → 404 com requestId', async () => {
    const res = await http().get('/nao-existe').expect(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  it('AppError vira status e código estável', async () => {
    const res = await http().get('/test/app-error').expect(409);
    expect(res.body).toMatchObject({ code: 'ORG_SLUG_TAKEN', detail: 'Slug em uso' });
  });

  it('erro inesperado → 500 sem vazar a mensagem interna, mas registrado no log', async () => {
    const res = await http().get('/test/boom').expect(500);
    expect(res.body.code).toBe('INTERNAL');
    expect(JSON.stringify(res.body)).not.toContain('segredo interno');
    expect(h.logs.some((l) => l.msg === 'erro não tratado')).toBe(true);
  });

  it('500 de erro do pg: o log guarda código e constraint, nunca detail/where/parâmetros', async () => {
    await http().get('/test/pg-unique').expect(500);
    const entry = h.logs.filter((l) => l.msg === 'erro não tratado').at(-1)!;
    expect(entry.err).toMatchObject({
      code: '23505',
      constraint: 'users_email_key',
      table: 'users',
      message: expect.stringContaining('users_email_key'),
    });
    expect(JSON.stringify(entry)).not.toContain('vitima@exemplo.com');
    expect(JSON.stringify(entry)).not.toContain('Vítima');
  });

  it('deadlock do Postgres → 409 CONCURRENT_UPDATE (pode repetir), sem vazar a mensagem', async () => {
    const res = await http().get('/test/deadlock').expect(409);
    expect(res.body.code).toBe('CONCURRENT_UPDATE');
    expect(JSON.stringify(res.body)).not.toContain('deadlock detected');
  });

  it('validação zod → 400 com a lista de campos', async () => {
    const res = await http().post('/test/validate').send({ email: 'x', password: '1' }).expect(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    const paths = (res.body.errors as { path: string }[]).map((e) => e.path).sort();
    expect(paths).toEqual(['email', 'name', 'password']);
  });

  it('corpo válido é normalizado pelo schema', async () => {
    const res = await http()
      .post('/test/validate')
      .send({ email: ' Ana@X.COM ', password: 'senha-muito-longa', name: 'Ana' })
      .expect(201);
    expect(res.body.email).toBe('ana@x.com');
  });
});

describe('requestId', () => {
  it('reaproveita um X-Request-Id seguro vindo do proxy', async () => {
    const res = await http().get('/health/live').set('X-Request-Id', 'abc-123-def-456').expect(200);
    expect(res.headers['x-request-id']).toBe('abc-123-def-456');
  });

  it('descarta X-Request-Id com caracteres perigosos', async () => {
    const res = await http().get('/health/live').set('X-Request-Id', '<script>alert(1)</script>');
    expect(res.headers['x-request-id']).not.toContain('<');
  });
});

describe('segurança HTTP', () => {
  it('envia cabeçalhos do helmet e esconde X-Powered-By', async () => {
    const res = await http().get('/health/live');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS libera só as origens configuradas, com credenciais', async () => {
    const ok = await http().options('/health/live').set('Origin', 'http://app.localhost');
    expect(ok.headers['access-control-allow-origin']).toBe('http://app.localhost');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const denied = await http().options('/health/live').set('Origin', 'https://malicioso.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rate limit devolve 429 com Retry-After', async () => {
    await http().get('/test/limited').expect(200);
    await http().get('/test/limited').expect(200);
    const res = await http().get('/test/limited').expect(429);
    expect(res.body.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rate limit conta IPv6 pelo /64: trocar de endereço no mesmo prefixo não escapa', async () => {
    // O harness confia no proxy de loopback, então X-Forwarded-For define o IP do cliente.
    const from = (ip: string) => http().get('/test/limited-v6').set('X-Forwarded-For', ip);
    await from('2001:db8:1:2::a').expect(200);
    await from('2001:db8:1:2:ffff::b').expect(200);
    await from('2001:db8:1:2:1234:5678:9abc:def0').expect(429);
    // Outro /64 tem a própria cota.
    await from('2001:db8:1:3::a').expect(200);
  });

  it('log de acesso não contém cabeçalhos sensíveis', async () => {
    await http()
      .get('/health/live')
      .set('Authorization', 'Bearer secreto')
      .set('Cookie', 'access=x');
    const raw = JSON.stringify(h.logs);
    expect(raw).not.toContain('secreto');
    expect(raw).not.toContain('access=x');
  });
});
