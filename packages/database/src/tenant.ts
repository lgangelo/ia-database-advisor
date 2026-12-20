import { AppError, isUuid } from '@advisor/core';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import * as schema from './schema';

/**
 * Contexto de acesso montado pelo backend (nunca a partir de dado livre do cliente).
 * - orgId: organização ativa, já validada contra a membership.
 * - userId: usuário autenticado (permite listar as próprias organizações/memberships).
 * - invitationTokenHash: hash do token de convite, só no fluxo de aceite.
 */
export interface TenantContext {
  orgId?: string | null;
  userId?: string | null;
  invitationTokenHash?: string | null;
}

export type Database = NodePgDatabase<typeof schema>;

export interface Tx {
  client: pg.PoolClient;
  db: Database;
}

function assertUuidOrEmpty(field: string, value: string | null | undefined): string {
  if (value == null || value === '') return '';
  if (!isUuid(value)) {
    throw new AppError(
      'internal',
      'TENANT_CONTEXT_INVALID',
      `Contexto de tenant inválido: ${field}`,
    );
  }
  return value;
}

/**
 * Executa `fn` numa transação com o contexto aplicado via `set_config(..., true)` (equivale a SET LOCAL):
 * as políticas RLS leem esses valores e eles somem no COMMIT/ROLLBACK, sem vazar para a próxima
 * requisição que reutilizar a mesma conexão do pool.
 */
export async function withTenant<T>(
  pool: pg.Pool,
  ctx: TenantContext,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const orgId = assertUuidOrEmpty('orgId', ctx.orgId);
  const userId = assertUuidOrEmpty('userId', ctx.userId);
  const invitation = ctx.invitationTokenHash ?? '';

  const client = await pool.connect();
  // Se o ROLLBACK falhar, a conexão pode estar morta ou presa numa transação abortada: ela é
  // descartada (release com erro) em vez de voltar ao pool.
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.org_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.invitation_token_hash', $3, true)`,
      [orgId, userId, invitation],
    );
    const result = await fn({ client, db: drizzle(client, { schema }) });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    });
    throw err;
  } finally {
    client.release(broken);
  }
}
