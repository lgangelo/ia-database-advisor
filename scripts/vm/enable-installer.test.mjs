// scripts/vm/enable-installer.sh remonta o install.sh publicado a partir do repositório (assemble) e só
// o aceita se o SHA-256 bater com o SHA256SUMS assinado. Este teste garante que o assemble gera
// exatamente o que build-release.sh + sign-release.sh geram, inclusive a versão embutida (P-31).
// Precisa de bash e gpg (chave descartável num GNUPGHOME temporário); no Windows, só com
// ADVISOR_TEST_BASH=1 (Git Bash).
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const hasBash =
  (process.platform !== 'win32' || process.env.ADVISOR_TEST_BASH === '1') &&
  spawnSync('bash', ['-c', 'command -v gpg && command -v gpgv']).status === 0;

const SCRIPT = resolve(root, 'scripts/vm/enable-installer-assemble.test.sh');

describe.skipIf(!hasBash)('enable-installer.sh: assemble', () => {
  it('remonta o install.sh e o install.ps1 iguais aos da release assinada, com a versão embutida', () => {
    const r = spawnSync('bash', [SCRIPT, root], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('IGUAL');
  }, 60_000);
});
