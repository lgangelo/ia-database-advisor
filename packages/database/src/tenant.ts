import { AppError, isUuid } from '@advisor/core';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import * as schema from './schema';

/**
 * Contexto de acesso montado pelo backend (nunca a partir de dado livre do cliente).
 * - orgId: organização ativa, já validada contra a membership.
 * - userId: usuário autenticado (permite listar as próprias organizações/memberships).
 * - invitationTokenHash: hash do token de convite, só no fluxo de aceite.
 * - agentId: agente do cabeçalho assinado, só para achar o agente e a credencial na autenticação.
 * - enrollmentTokenHash: hash do token de enrollment, só no POST /agent/v1/enroll.
 */
export interface TenantContext {
  orgId?: string | null;
  userId?: string | null;
  invitationTokenHash?: string | null;
  agentId?: string | null;
  enrollmentTokenHash?: string | null;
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
  const agentId = assertUuidOrEmpty('agentId', ctx.agentId);
  const enrollment = ctx.enrollmentTokenHash ?? '';

  const client = await pool.connect();
  // Se o ROLLBACK falhar, a conexão pode estar morta ou presa numa transação abortada: ela é
  // descartada (release com erro) em vez de voltar ao pool.
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.org_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.invitation_token_hash', $3, true),
              set_config('app.agent_id', $4, true),
              set_config('app.enrollment_token_hash', $5, true)`,
      [orgId, userId, invitation, agentId, enrollment],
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

/**
 * Troca a organização ativa dentro da transação corrente, depois que o backend descobriu a
 * organização por um caminho que não é a URL (token de enrollment, agente autenticado).
 * Limpa os contextos de descoberta: daqui em diante vale só o tenant.
 */
export async function switchTenantOrg(
  client: Pick<pg.PoolClient, 'query'>,
  orgId: string,
): Promise<void> {
  const id = assertUuidOrEmpty('orgId', orgId);
  if (!id)
    throw new AppError('internal', 'TENANT_CONTEXT_INVALID', 'Contexto de tenant inválido: orgId');
  await client.query(
    `SELECT set_config('app.org_id', $1, true),
            set_config('app.agent_id', '', true),
            set_config('app.enrollment_token_hash', '', true)`,
    [id],
  );
}
