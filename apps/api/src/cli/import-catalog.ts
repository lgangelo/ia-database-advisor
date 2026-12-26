import { readFile } from 'node:fs/promises';
import { importCatalog } from '@advisor/billing';
import { baseEnvSchema, loadConfig, postgresUrlSchema } from '@advisor/config';
import { createPool } from '@advisor/database';

// Publica o catálogo de planos (E03-02). Usa o papel de migração: a aplicação só lê o catálogo.
// Uso: DATABASE_MIGRATOR_URL=... node dist/cli/import-catalog.js catalogo.json
async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) throw new Error('informe o arquivo do catálogo (ver docs/BILLING.md)');
  const env = loadConfig(baseEnvSchema.extend({ DATABASE_MIGRATOR_URL: postgresUrlSchema }));
  const pool = createPool({ connectionString: env.DATABASE_MIGRATOR_URL, max: 1 });
  try {
    const r = await importCatalog(pool, JSON.parse(await readFile(file, 'utf8')), new Date());
    process.stdout.write(
      `publicados: ${r.published.join(', ') || 'nenhum'}; já existiam: ${r.skipped.join(', ') || 'nenhum'}\n`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
