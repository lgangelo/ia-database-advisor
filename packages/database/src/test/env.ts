import type pg from 'pg';
import { createPool } from '../pool';

export { type PlanWatcher, watchPlans } from './plans';

/**
 * Conexões para os testes de integração. Variáveis (as mesmas do infrastructure/docker/.env da VM):
 * PGHOST, PGPORT, ADVISOR_MIGRATOR_PASSWORD, ADVISOR_APP_PASSWORD, ADVISOR_TEST_DB (padrão advisor_test).
 */
export function testPools(): { migrator: pg.Pool; app: pg.Pool; database: string } {
  const database = process.env.ADVISOR_TEST_DB ?? 'advisor_test';
  // Proteção: os testes apagam o schema inteiro. Nunca rodar fora de um banco *_test.
  if (!database.endsWith('_test')) {
    throw new Error(
      `Recusado: testes de integração só rodam em banco *_test (recebido: ${database})`,
    );
  }
  for (const v of ['ADVISOR_MIGRATOR_PASSWORD', 'ADVISOR_APP_PASSWORD']) {
    if (!process.env[v]) throw new Error(`Variável ${v} não definida para os testes de integração`);
  }
  const common = {
    host: process.env.PGHOST ?? '127.0.0.1',
    port: Number(process.env.PGPORT ?? 5432),
    database,
  };
  return {
    database,
    migrator: createPool({
      ...common,
      user: 'advisor_migrator',
      password: process.env.ADVISOR_MIGRATOR_PASSWORD!,
      max: 2,
    }),
    app: createPool({
      ...common,
      user: 'advisor_app',
      password: process.env.ADVISOR_APP_PASSWORD!,
      max: 1, // 1 conexão: prova que o contexto não vaza entre transações na mesma conexão
    }),
  };
}

export async function resetSchema(migrator: pg.Pool): Promise<void> {
  await migrator.query('DROP SCHEMA IF EXISTS advisor CASCADE');
}
