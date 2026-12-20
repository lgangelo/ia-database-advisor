import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, readMigrations } from './migrate';
import { withTenant } from './tenant';

describe('readMigrations', () => {
  it('lê só arquivos NNNN_nome.sql, em ordem, com checksum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '0002_b.sql'), 'select 2;');
    writeFileSync(join(dir, '0001_a.sql'), 'select 1;');
    writeFileSync(join(dir, 'README.md'), 'x');
    writeFileSync(join(dir, '3_errado.sql'), 'x');
    const files = readMigrations(dir);
    expect(files.map((f) => `${f.version}_${f.name}`)).toEqual(['0001_a', '0002_b']);
    expect(files[0]!.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('encontra a migration da Camada 1 no repositório', () => {
    expect(readMigrations(MIGRATIONS_DIR).map((m) => m.version)).toContain('0001');
  });
});

describe('withTenant', () => {
  it('recusa orgId que não é UUID antes de abrir conexão', async () => {
    const pool = {
      connect: () => {
        throw new Error('não deveria conectar');
      },
    } as unknown as pg.Pool;
    await expect(
      withTenant(pool, { orgId: "x'; drop table" }, async () => 1),
    ).rejects.toMatchObject({
      code: 'TENANT_CONTEXT_INVALID',
    });
  });
});
