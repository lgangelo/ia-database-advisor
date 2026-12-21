// Os instaladores reais passam pelo sign-release.sh (ADR-0006) em modo de desenvolvimento: os
// marcadores são encontrados, a verificação é embutida e o resultado continua válido. O modo
// required (com chave descartável) é coberto por scripts/signing/signing.test.mjs.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const hasBash = process.platform !== 'win32' && spawnSync('bash', ['-c', 'true']).status === 0;
const dist = mkdtempSync(join(tmpdir(), 'advisor-dist-'));
afterAll(() => rmSync(dist, { recursive: true, force: true }));

describe.skipIf(!hasBash)('instaladores + sign-release.sh (modo dev)', () => {
  it('embute a verificação no install.sh e no install.ps1', () => {
    copyFileSync(join(root, 'agent', 'installer', 'install.sh'), join(dist, 'install.sh'));
    copyFileSync(join(root, 'agent', 'installer', 'install.ps1'), join(dist, 'install.ps1'));
    writeFileSync(join(dist, 'advisor-agent_linux_amd64'), 'binario de teste\n');
    const r = spawnSync('bash', [join(root, 'scripts', 'signing', 'sign-release.sh'), dist], {
      encoding: 'utf8',
      env: { ...process.env, ADVISOR_SIGNING_MODE: 'dev', ADVISOR_ALLOW_DEV_SIGNING: '1' },
    });
    expect(r.status, r.stderr).toBe(0);
    const sh = readFileSync(join(dist, 'install.sh'), 'utf8');
    expect(sh).toMatch(/^ADVISOR_RELEASE_SIGNING='dev' +# @advisor-signing-mode@$/m);
    expect(sh).toContain('advisor_verify_release() {');
    expect(sh).not.toMatch(/^# @advisor-verify-release@$/m);
    expect(spawnSync('bash', ['-n', join(dist, 'install.sh')]).status).toBe(0);
    const ps1 = readFileSync(join(dist, 'install.ps1'), 'utf8');
    expect(ps1).toMatch(/^\$AdvisorReleaseSigning = 'dev' +# @advisor-signing-mode@$/m);
    expect(ps1).toContain('function Test-AdvisorRelease');
    expect(ps1).toMatch(
      /^\$AdvisorPublisherThumbprint = '' +# @advisor-authenticode-thumbprint@$/m,
    );
    expect(ps1).toMatch(/^\$AdvisorPublisherIssuer = '' +# @advisor-authenticode-issuer@$/m);
    expect(readFileSync(join(dist, 'SHA256SUMS'), 'utf8')).toMatch(/ {2}install\.ps1\n/);
  });
});
