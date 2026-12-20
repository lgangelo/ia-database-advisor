import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBoundaries } from './check-boundaries.mjs';

const dirs = [];
function fixture(layout) {
  const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  dirs.push(root);
  for (const [path, pkg] of Object.entries(layout)) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, 'package.json'), JSON.stringify(pkg));
  }
  return root;
}
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('checkBoundaries', () => {
  it('aceita dependências permitidas', () => {
    const root = fixture({
      'packages/core': { name: '@advisor/core' },
      'packages/database': {
        name: '@advisor/database',
        dependencies: { '@advisor/core': 'workspace:*' },
      },
    });
    expect(checkBoundaries(root)).toEqual([]);
  });

  it('rejeita payments dependendo de entitlements', () => {
    const root = fixture({
      'packages/payments': {
        name: '@advisor/payments',
        dependencies: { '@advisor/entitlements': 'workspace:*' },
      },
      'packages/entitlements': { name: '@advisor/entitlements' },
    });
    expect(checkBoundaries(root)).toEqual([
      'packages/payments: dependência proibida em @advisor/entitlements',
    ]);
  });

  it('rejeita pacote fora da matriz e nome divergente da pasta', () => {
    const root = fixture({ 'packages/novo': { name: '@advisor/outro' } });
    expect(checkBoundaries(root)).toHaveLength(2);
  });

  it('rejeita pacote dependendo de app', () => {
    const root = fixture({
      'apps/api': { name: '@advisor/api' },
      'packages/core': { name: '@advisor/core', dependencies: { '@advisor/api': 'workspace:*' } },
    });
    expect(checkBoundaries(root)[0]).toMatch(/não podem depender de apps/);
  });
});
