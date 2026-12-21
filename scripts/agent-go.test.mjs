// O verify não pode exigir Go instalado: sem Go, o passo do agente avisa e sai com 0.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');

describe('scripts/agent-go.mjs', () => {
  it('sem Go no PATH: pula com aviso e exit 0', () => {
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'agent-go.mjs')], {
      env: { PATH: join(root, 'nao-existe') },
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('PULADA');
  });

  it('faz parte do pnpm verify', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.scripts['agent:test']).toBe('node scripts/agent-go.mjs');
    expect(pkg.scripts.verify).toContain('pnpm agent:test');
  });
});

describe('agente Go: versões fixas e módulo sem CGO', () => {
  const vmTest = readFileSync(join(root, 'scripts', 'vm-test.sh'), 'utf8');
  const goMod = readFileSync(join(root, 'agent', 'go.mod'), 'utf8');
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');

  it('vm-test.sh usa imagem golang de versão exata e roda o passo do agente', () => {
    expect(vmTest).toMatch(/^GO_IMAGE="\$\{GO_IMAGE:-golang:\d+\.\d+\.\d+-bookworm\}"$/m);
    expect(vmTest).toContain('agent_go_tests');
    expect(vmTest).toContain('CGO_ENABLED=0');
  });

  it('CI instala a mesma versão do Go do vm-test.sh', () => {
    const image = vmTest.match(/golang:(\d+\.\d+\.\d+)-bookworm/)[1];
    expect(ci).toContain(`go-version: '${image}'`);
  });

  it('go.mod com go.sum versionado e SQLite em Go puro (sem mattn/go-sqlite3)', () => {
    expect(existsSync(join(root, 'agent', 'go.sum'))).toBe(true);
    expect(goMod).toContain('modernc.org/sqlite');
    expect(goMod).not.toContain('mattn/go-sqlite3');
  });

  it('lista negada da guarda de licenciamento existe', () => {
    expect(existsSync(join(root, 'agent', 'scripts', 'licensing', 'denylist.txt'))).toBe(true);
  });
});
