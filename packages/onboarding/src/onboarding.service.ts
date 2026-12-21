import {
  type AgentSummary,
  type CollectorIssue,
  type CollectorStatus,
  type DatabaseInstance,
  type InstanceLiveStatus,
  ONBOARDING_STEPS,
  type OnboardingResponse,
  type OnboardingStep,
  type OnboardingStepKey,
} from '@advisor/contracts';
import { AppError, isUuid } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';

/** Banco com a primeira e a última coleta válida (gravadas pela ingestão, migration 0009). */
export interface InstanceWithCollection extends DatabaseInstance {
  firstCollectionAt: string | null;
  lastCollectionAt: string | null;
}

/** Erros de conexão do agente (mesmos códigos dos coletores Go de SQL Server e PostgreSQL). */
export const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'AUTH_FAILED',
  'CONNECTION_FAILED',
  'TIMEOUT',
]);
/** Falta de GRANT: o cliente corrige rodando o script da versão. */
export const PERMISSION_DENIED = 'PERMISSION_DENIED';

const minIso = (xs: readonly (string | null | undefined)[]) =>
  xs.filter((x): x is string => !!x).sort()[0] ?? null;
const maxIso = (xs: readonly (string | null | undefined)[]) =>
  xs
    .filter((x): x is string => !!x)
    .sort()
    .at(-1) ?? null;

/** Status ao vivo de um banco (E08-04), a partir do último heartbeat do agente dele. */
export function liveStatus(
  instance: InstanceWithCollection,
  agent: AgentSummary | undefined,
): InstanceLiveStatus {
  const collectors: CollectorStatus[] = (agent?.heartbeat?.collectors ?? []).filter(
    (c) => c.instanceRef === instance.id,
  );
  const issue = (c: CollectorStatus): CollectorIssue => ({
    collector: c.id,
    code: c.lastError!.code,
    message: c.lastError!.message,
  });
  const connErr = collectors.find(
    (c) => c.state === 'error' && c.lastError && CONNECTION_ERROR_CODES.has(c.lastError.code),
  );
  const anyOk = collectors.some((c) => c.state === 'ok' || c.lastSuccessAt !== null);
  const { firstCollectionAt, lastCollectionAt, ...rest } = instance;
  return {
    instance: rest,
    agentName: agent?.name ?? '—',
    agentStatus: agent?.status ?? 'revoked',
    firstCollectionAt,
    lastCollectionAt,
    connection: connErr
      ? { state: 'failed', error: connErr.lastError }
      : { state: anyOk ? 'ok' : 'unknown', error: null },
    permissionErrors: collectors.filter((c) => c.lastError?.code === PERMISSION_DENIED).map(issue),
    partialCoverage: collectors
      .filter(
        (c) => c.state === 'disabled' && c.lastError && c.lastError.code !== PERMISSION_DENIED,
      )
      .map(issue),
    collectors: {
      ok: collectors.filter((c) => c.state === 'ok').length,
      error: collectors.filter((c) => c.state === 'error').length,
      disabled: collectors.filter((c) => c.state === 'disabled').length,
      starting: collectors.filter((c) => c.state === 'starting').length,
    },
  };
}

/**
 * Checklist derivado (E08-01) e ponto de retomada (E08-05). Função pura: só o que existe conta.
 * "Agente registrado" (pré-cadastro) ≠ concluído; conclusão = primeira coleta válida.
 */
export function deriveOnboarding(input: {
  orgCreatedAt: string | null;
  agents: readonly AgentSummary[];
  instances: readonly InstanceWithCollection[];
}): OnboardingResponse {
  const active = input.agents.filter((a) => a.status !== 'revoked');
  const activeIds = new Set(active.map((a) => a.id));
  const installed = active.filter((a) => a.enrolledAt !== null);
  const online = active.filter((a) => a.status === 'online');
  const onActive = input.instances.filter((i) => activeIds.has(i.agentId));
  const firstCollection = minIso(input.instances.map((i) => i.firstCollectionAt));

  const state: Record<OnboardingStepKey, { done: boolean; at: string | null }> = {
    organization: { done: true, at: input.orgCreatedAt },
    server_registered: { done: active.length > 0, at: minIso(active.map((a) => a.createdAt)) },
    agent_installed: { done: installed.length > 0, at: minIso(installed.map((a) => a.enrolledAt)) },
    agent_online: { done: online.length > 0, at: maxIso(online.map((a) => a.lastHeartbeatAt)) },
    instance_added: { done: onActive.length > 0, at: minIso(onActive.map((i) => i.createdAt)) },
    first_collection: { done: firstCollection !== null, at: firstCollection },
  };
  const steps: OnboardingStep[] = ONBOARDING_STEPS.map((key) => ({ key, ...state[key] }));
  const completed = state.first_collection.done;
  const byId = new Map(input.agents.map((a) => [a.id, a]));
  return {
    completed,
    completedAt: firstCollection,
    current: completed ? null : (steps.find((s) => !s.done)?.key ?? null),
    steps,
    agents: active.map((a) => ({
      id: a.id,
      name: a.name,
      os: a.os,
      status: a.status,
      lastHeartbeatAt: a.lastHeartbeatAt,
      enrolledAt: a.enrolledAt,
    })),
    instances: input.instances.map((i) => liveStatus(i, byId.get(i.agentId))),
  };
}

interface InstanceRow {
  id: string;
  agent_id: string;
  name: string;
  engine: DatabaseInstance['engine'];
  environment: DatabaseInstance['environment'];
  collection_interval_seconds: number | null;
  created_at: Date;
  first_collection_at: Date | null;
  last_collection_at: Date | null;
}

export interface OnboardingServiceDeps {
  pool: pg.Pool;
  /** Lista de agentes da organização (AgentsService.list): status e heartbeat já derivados. */
  agents: { list(orgId: string): Promise<AgentSummary[]> };
}

/** Onboarding da organização: tudo lido sob RLS, nada gravado aqui. */
export class OnboardingService {
  constructor(private readonly deps: OnboardingServiceDeps) {}

  async get(orgId: string): Promise<OnboardingResponse> {
    if (!isUuid(orgId)) throw new AppError('not_found', 'NOT_FOUND', 'Organização não encontrada.');
    const agents = await this.deps.agents.list(orgId);
    const { orgCreatedAt, instances } = await withTenant(
      this.deps.pool,
      { orgId },
      async ({ client }) => {
        const org = await client.query<{ created_at: Date }>(
          'SELECT created_at FROM organizations WHERE id = $1',
          [orgId],
        );
        const { rows } = await client.query<InstanceRow>(
          `SELECT id, agent_id, name, engine, environment, collection_interval_seconds, created_at,
                  first_collection_at, last_collection_at
             FROM database_instances
            WHERE deleted_at IS NULL
            ORDER BY lower(name), id`,
        );
        return {
          orgCreatedAt: org.rows[0]?.created_at.toISOString() ?? null,
          instances: rows.map((r): InstanceWithCollection => ({
            id: r.id,
            agentId: r.agent_id,
            name: r.name,
            engine: r.engine,
            environment: r.environment,
            collectionIntervalSeconds: r.collection_interval_seconds,
            createdAt: r.created_at.toISOString(),
            firstCollectionAt: r.first_collection_at?.toISOString() ?? null,
            lastCollectionAt: r.last_collection_at?.toISOString() ?? null,
          })),
        };
      },
    );
    return deriveOnboarding({ orgCreatedAt, agents, instances });
  }
}
