import { createLogger } from '@advisor/core';
import { baseEnvSchema, loadConfig, postgresUrlSchema } from '@advisor/config';
import { runMigrations } from '../migrate';
import { createPool } from '../pool';

// Uso: DATABASE_MIGRATOR_URL=postgres://advisor_migrator:...@host:5432/advisor_dev pnpm --filter @advisor/database migrate
async function main(): Promise<void> {
  const env = loadConfig(baseEnvSchema.extend({ DATABASE_MIGRATOR_URL: postgresUrlSchema }));
  const logger = createLogger({ name: 'migrate', level: env.LOG_LEVEL });
  const pool = createPool({ connectionString: env.DATABASE_MIGRATOR_URL, max: 1 });
  try {
    const { applied } = await runMigrations(pool);
    logger.info({ applied }, applied.length ? 'migrations aplicadas' : 'nada a aplicar');
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
