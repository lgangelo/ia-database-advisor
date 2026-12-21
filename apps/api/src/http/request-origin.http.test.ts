import { gzipSync } from 'node:zlib';
import { Body, Controller, HttpCode, Module, Post } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public, SkipCsrf } from '../auth/guards';
import { type Harness, startTestApp } from '../test/harness';

// Rota pública e sem CSRF, como o login: o caso que o CSRF de login explorava.
@Public()
@SkipCsrf()
@Controller('api/v1/teste-origem')
class OriginProbeController {
  @Post()
  @HttpCode(200)
  echo(@Body() body: unknown) {
    return { body: body ?? null };
  }
}

@Module({ controllers: [OriginProbeController] })
class OriginProbeModule {}

let h: Harness;
const http = () => request(h.app.getHttpServer());
const PATH = '/api/v1/teste-origem';

beforeAll(async () => {
  // O harness usa CORS_ORIGINS=http://app.localhost.
  h = await startTestApp({ extraModules: [{ module: OriginProbeModule }] });
});
afterAll(async () => {
  await h.app.close();
});

describe('só JSON nas rotas da API', () => {
  it('JSON passa', async () => {
    const res = await http().post(PATH).send({ email: 'a@b.c' }).expect(200);
    expect(res.body).toEqual({ body: { email: 'a@b.c' } });
  });

  it('formulário urlencoded (o que um <form> de outro site manda) → 415', async () => {
    const res = await http()
      .post(PATH)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send('email=atacante%40x.com&password=senha-do-atacante')
      .expect(415);
    expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('text/plain e multipart também → 415', async () => {
    await http().post(PATH).set('Content-Type', 'text/plain').send('{"email":"a@b.c"}').expect(415);
    await http().post(PATH).field('email', 'a@b.c').expect(415);
  });

  it('POST sem corpo (ex.: logout, refresh) continua aceito', async () => {
    await http().post(PATH).expect(200, { body: null });
  });

  it('o limite de tamanho do JSON continua o mesmo (100 KB)', async () => {
    const res = await http()
      .post(PATH)
      .send({ x: 'a'.repeat(101 * 1024) })
      .expect(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('Origin e Sec-Fetch-Site em métodos que alteram estado', () => {
  it('Origin de outro site → 403, mesmo em rota @SkipCsrf', async () => {
    const res = await http()
      .post(PATH)
      .set('Origin', 'https://malicioso.example')
      .send({ email: 'a@b.c' })
      .expect(403);
    expect(res.body.code).toBe('CSRF_INVALID');
  });

  it('Origin "null" (iframe sandbox, data:) → 403', async () => {
    await http().post(PATH).set('Origin', 'null').send({}).expect(403);
  });

  it('Origin em CORS_ORIGINS → passa', async () => {
    await http().post(PATH).set('Origin', 'http://app.localhost').send({}).expect(200);
  });

  it('Origin igual à própria origem da requisição → passa (mesmo fora de CORS_ORIGINS)', async () => {
    await http()
      .post(PATH)
      .set('Host', 'advisor.exemplo.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://advisor.exemplo.com')
      .send({})
      .expect(200);
    // Mesmo host, outro esquema: não é a mesma origem.
    await http()
      .post(PATH)
      .set('Host', 'advisor.exemplo.com')
      .set('Origin', 'https://advisor.exemplo.com')
      .send({})
      .expect(403);
  });

  it('Sec-Fetch-Site: cross-site sem Origin permitido → 403; same-origin passa', async () => {
    await http().post(PATH).set('Sec-Fetch-Site', 'cross-site').send({}).expect(403);
    await http().post(PATH).set('Sec-Fetch-Site', 'same-origin').send({}).expect(200);
  });

  it('GET não é afetado', async () => {
    await http().get('/health/live').set('Origin', 'https://malicioso.example').expect(200);
  });
});

describe('rotas do agente ficam de fora', () => {
  it('Origin estranho e corpo gzip/octet-stream não mudam a resposta do agente', async () => {
    // Sem assinatura: 401 do próprio gateway, não 403/415 da regra do navegador.
    const res = await http()
      .post('/agent/v1/heartbeat')
      .set('Origin', 'https://malicioso.example')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync(Buffer.from('{}')))
      .expect(401);
    expect(res.body.code).toBe('AGENT_UNAUTHENTICATED');
  });
});
