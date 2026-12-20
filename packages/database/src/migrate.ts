import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppError } from '@advisor/core';
import type pg from 'pg';
import { APP_SCHEMA } from './pool';

/** Pasta das migrations versionadas (funciona a partir de src/ e de dist/). */
export const MIGRATIONS_DIR = resolve(__dirname, '..', 'migrations');

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_KEY = 4_242_001; // pg_advisory_lock: impede duas execuções simultâneas

export interface MigrationFile {
  version: string;
  name: string;
  checksum: string;
  sql: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort()
    .map((file) => {
      const [, version, name] = FILE_RE.exec(file)!;
      const sql = readFileSync(join(dir, file), 'utf8');
      return {
        version: version!,
        name: name!,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    });
}

/**
 * Aplica as migrations pendentes, cada uma em sua transação.
 * Migration já aplicada cujo arquivo mudou é erro: migrations publicadas são imutáveis.
 */
export async function runMigrations(
  pool: pg.Pool,
  dir: string = MIGRATIONS_DIR,
): Promise<{ applied: string[] }> {
  const files = readMigrations(dir);
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${APP_SCHEMA}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${APP_SCHEMA}.schema_migrations (
      version    text PRIMARY KEY,
      name       text NOT NULL,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      `SELECT version, checksum FROM ${APP_SCHEMA}.schema_migrations`,
    );
    const done = new Map(rows.map((r) => [r.version, r.checksum]));

    for (const m of files) {
      const previous = done.get(m.version);
      if (previous !== undefined) {
        if (previous !== m.checksum) {
          throw new AppError(
            'internal',
            'MIGRATION_CHECKSUM_MISMATCH',
            `A migration ${m.version}_${m.name} foi alterada depois de aplicada. Crie uma nova migration.`,
          );
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query(
          `INSERT INTO ${APP_SCHEMA}.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)`,
          [m.version, m.name, m.checksum],
        );
        await client.query('COMMIT');
        applied.push(`${m.version}_${m.name}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    }
    return { applied };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}
