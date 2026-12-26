// Versão da plataforma (T-183): um número só, no package.json, com a entrada correspondente na lista.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// No Windows, o bash do PATH pode ser o do WSL: usa o do Git.
const gitBash = 'C:/Program Files/Git/bin/bash.exe';
const bash = process.platform === 'win32' ? gitBash : 'bash';
const hasBash = process.platform !== 'win32' || existsSync(gitBash);

describe('versão da plataforma', () => {
  it('é a mais recente do CHANGELOG.md', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const log = readFileSync(join(root, 'docs', 'CHANGELOG.md'), 'utf8');
    expect(/^## (\S+) \(\d{4}-\d{2}-\d{2}\)$/m.exec(log)?.[1]).toBe(version);
  });

  it.skipIf(!hasBash)('set-version.sh troca só a linha da versão no .env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'advisor-ver-'));
    try {
      const env = join(dir, 'env');
      writeFileSync(env, 'A=1\nADVISOR_VERSION=antiga\nB=2');
      const r = spawnSync(bash, ['scripts/vm/set-version.sh', env.replaceAll('\\', '/')], {
        cwd: root,
        encoding: 'utf8',
      });
      expect(r.status, r.stderr).toBe(0);
      const out = r.stdout.trim();
      expect(out).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{7,40}$/);
      expect(out.split('+')[0]).toBe(version);
      expect(readFileSync(env, 'utf8')).toBe(`A=1\nB=2\nADVISOR_VERSION=${out}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
