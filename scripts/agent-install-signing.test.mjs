// Os instaladores reais passam pelo sign-release.sh (ADR-0006) em modo de desenvolvimento: os
// marcadores são encontrados, a verificação é embutida e o resultado continua válido. O modo
// required (com chave descartável) é coberto por scripts/signing/signing.test.mjs.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    // Como no build-release.sh: a versão vai embutida nos instaladores e no RELEASE (P-31).
    for (const f of ['install.sh', 'install.ps1']) {
      const src = readFileSync(join(root, 'agent', 'installer', f), 'utf8');
      expect(src).toContain('__ADVISOR_RELEASE_VERSION__');
      // Bem maior que o buffer de um pipe: com `grep -q` + pipefail, a versão certa seria recusada.
      const padding = f === 'install.ps1' ? `\n${'# preenchimento\n'.repeat(6_000)}` : '';
      writeFileSync(
        join(dist, f),
        src.replaceAll('__ADVISOR_RELEASE_VERSION__', '0.0.1') + padding,
      );
    }
    writeFileSync(join(dist, 'RELEASE'), 'version=0.0.1\n');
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
  }, 30_000);
});
