import { newId } from '@advisor/core';
import type pg from 'pg';

export type ActorType = 'user' | 'agent' | 'system' | 'provider';

export interface AuditEvent {
  /** NULL para eventos globais de identidade (ex.: login). */
  organizationId?: string | null;
  actorType: ActorType;
  actorId?: string | null;
  /** Verbo no formato `<recurso>.<ação>` (ex.: organization.created). */
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  requestId?: string | null;
  ip?: string | null;
  /** Nunca colocar segredos, tokens ou senhas aqui. */
  metadata?: Record<string, unknown>;
}

const FORBIDDEN_METADATA = /pass(word)?|token|secret|hash|cookie|authorization/i;

/**
 * Grava um evento de auditoria na transação corrente (mesma transação da operação auditada:
 * se a operação falhar, o evento também não fica). A tabela é append-only para a aplicação.
 */
export async function recordAudit(
  client: Pick<pg.PoolClient, 'query'>,
  event: AuditEvent,
): Promise<string> {
  const metadata = event.metadata ?? {};
  const leaked = Object.keys(metadata).filter((k) => FORBIDDEN_METADATA.test(k));
  if (leaked.length) {
    throw new Error(`Auditoria recusada: metadata com campo sensível (${leaked.join(', ')})`);
  }
  const id = newId();
  await client.query(
    `INSERT INTO audit_logs
       (id, organization_id, actor_type, actor_id, action, target_type, target_id, request_id, ip, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      event.organizationId ?? null,
      event.actorType,
      event.actorId ?? null,
      event.action,
      event.targetType ?? null,
      event.targetId ?? null,
      event.requestId ?? null,
      event.ip ?? null,
      JSON.stringify(metadata),
    ],
  );
  return id;
}
