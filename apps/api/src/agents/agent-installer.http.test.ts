import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../config';
import { type Harness, startTestApp } from '../test/harness';
import { assertInstallersPresent } from './agent-installer.controller';

const dir = mkdtempSync(join(tmpdir(), 'advisor-installers-'));
// Bytes exatos: o servidor não pode reescrever o script (assinatura e Authenticode).
const SH = Buffer.from('#!/usr/bin/env bash\necho instalador \xe7\n', 'latin1');
const PS1 = Buffer.from(
  "param([string]$Token = '')\r\nWrite-Host 'ok'\r\n# SIG # Begin signature block\r\n",
);

let served: Harness;
let empty: Harness;
let linuxOnly: Harness;

beforeAll(async () => {
  writeFileSync(join(dir, 'install.sh'), SH);
  writeFileSync(join(dir, 'install.ps1'), PS1);
  served = await startTestApp({ env: { AGENT_INSTALLER_DIR: dir } });
  empty = await startTestApp();
  linuxOnly = await startTestApp({
    env: { AGENT_INSTALLER_DIR: dir, AGENT_INSTALLER_TARGETS: 'linux' },
  });
});
afterAll(async () => {
  await served.app.close();
  await empty.app.close();
  await linuxOnly.app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /agent/install.sh e /agent/install.ps1 (D-15)', () => {
  it('entrega os scripts byte a byte, como texto, sem cache sem revalidação', async () => {
    for (const [path, bytes] of [
      ['/agent/install.sh', SH],
      ['/agent/install.ps1', PS1],
    ] as const) {
      const res = await request(served.app.getHttpServer())
        .get(path)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(Buffer.compare(res.body as Buffer, bytes)).toBe(0);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('install.sh.asc: servido se estiver no diretório, 404 se não', async () => {
    await request(served.app.getHttpServer()).get('/agent/install.sh.asc').expect(404);
    writeFileSync(join(dir, 'install.sh.asc'), '-----BEGIN PGP SIGNATURE-----\n');
    const res = await request(served.app.getHttpServer()).get('/agent/install.sh.asc').expect(200);
    expect(res.text).toBe('-----BEGIN PGP SIGNATURE-----\n');
  });

  it('sem AGENT_INSTALLER_DIR → 404 com problem+json', async () => {
    const res = await request(empty.app.getHttpServer()).get('/agent/install.sh').expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('release só Linux: install.sh servido; install.ps1 → 404 mesmo com arquivo antigo', async () => {
    await request(linuxOnly.app.getHttpServer()).get('/agent/install.sh').expect(200);
    const res = await request(linuxOnly.app.getHttpServer()).get('/agent/install.ps1').expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('só os dois nomes fixos: nada da requisição vira caminho', async () => {
    const http = () => request(served.app.getHttpServer());
    await http().get('/agent/..%2Finstall.sh').expect(404);
    await http().get('/agent/SHA256SUMS').expect(404);
  });
});

describe('AGENT_INSTALLER_AVAILABLE=true exige os scripts', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://u:p@localhost:5432/advisor_test',
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGINS: 'http://app.localhost',
    JWT_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
    APP_URL: 'http://app.localhost',
    AGENT_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
    AGENT_INSTALLER_AVAILABLE: 'true',
  };

  it('com o diretório completo, sobe', () => {
    expect(() =>
      assertInstallersPresent(loadApiConfig({ ...base, AGENT_INSTALLER_DIR: dir })),
    ).not.toThrow();
  });

  it('diretório sem os arquivos → recusa subir, dizendo o que falta', () => {
    const vazio = mkdtempSync(join(tmpdir(), 'advisor-installers-vazio-'));
    try {
      expect(() =>
        assertInstallersPresent(loadApiConfig({ ...base, AGENT_INSTALLER_DIR: vazio })),
      ).toThrow(/install\.sh, install\.ps1/);
    } finally {
      rmSync(vazio, { recursive: true, force: true });
    }
  });

  it('release só Linux exige só o install.sh', () => {
    const linux = mkdtempSync(join(tmpdir(), 'advisor-installers-linux-'));
    try {
      const cfg = { ...base, AGENT_INSTALLER_DIR: linux, AGENT_INSTALLER_TARGETS: 'linux' };
      expect(() => assertInstallersPresent(loadApiConfig(cfg))).toThrow(/faltam install\.sh em/);
      writeFileSync(join(linux, 'install.sh'), SH);
      expect(() => assertInstallersPresent(loadApiConfig(cfg))).not.toThrow();
    } finally {
      rmSync(linux, { recursive: true, force: true });
    }
  });

  it('scripts em outro servidor (AGENT_INSTALL_BASE_URL) dispensam o diretório', () => {
    expect(() =>
      assertInstallersPresent(
        loadApiConfig({ ...base, AGENT_INSTALL_BASE_URL: 'https://get.exemplo.com.br' }),
      ),
    ).not.toThrow();
  });
});
