import type { AgentSummary, CollectorStatus } from '@advisor/contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  deriveOnboarding,
  type InstanceWithCollection,
  liveStatus,
  OnboardingService,
} from './onboarding.service';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const A1 = '0193f6c2-0000-7000-8000-0000000000a1';
const A2 = '0193f6c2-0000-7000-8000-0000000000a2';
const I1 = '0193f6a0-1111-7222-8333-000000000001';

function agent(over: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: A1,
    name: 'Servidor 1',
    os: 'linux',
    status: 'pending_install',
    hostname: null,
    arch: null,
    osVersion: null,
    agentVersion: null,
    enrolledAt: null,
    lastHeartbeatAt: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    revokedAt: null,
    pendingEnrollmentExpiresAt: null,
    heartbeat: null,
    ...over,
  };
}

function inst(over: Partial<InstanceWithCollection> = {}): InstanceWithCollection {
  return {
    id: I1,
    agentId: A1,
    name: 'ERP',
    engine: 'sqlserver',
    environment: 'production',
    collectionIntervalSeconds: null,
    createdAt: '2026-12-21T10:10:00.000Z',
    firstCollectionAt: null,
    lastCollectionAt: null,
    ...over,
  };
}

function collector(over: Partial<CollectorStatus> = {}): CollectorStatus {
  return {
    id: 'sqlserver.sessions',
    instanceRef: I1,
    state: 'ok',
    lastSuccessAt: '2026-12-21T10:20:00.000Z',
    lastError: null,
    ...over,
  };
}

const withHeartbeat = (collectors: CollectorStatus[]) =>
  agent({
    status: 'online',
    enrolledAt: '2026-12-21T10:05:00.000Z',
    lastHeartbeatAt: '2026-12-21T10:20:00.000Z',
    heartbeat: {
      uptimeSeconds: 60,
      bufferBytes: 0,
      bufferOldestAt: null,
      droppedBatches: 0,
      collectors,
    },
  });

const derive = (agents: AgentSummary[], instances: InstanceWithCollection[] = []) =>
  deriveOnboarding({ orgCreatedAt: '2026-12-21T09:00:00.000Z', agents, instances });

describe('checklist derivado do estado real (E08-01, E08-05)', () => {
  it('organização nova: retoma no cadastro do servidor', () => {
    const o = derive([]);
    expect(o.completed).toBe(false);
    expect(o.current).toBe('server_registered');
    expect(o.steps.map((s) => [s.key, s.done])).toEqual([
      ['organization', true],
      ['server_registered', false],
      ['agent_installed', false],
      ['agent_online', false],
      ['instance_added', false],
      ['first_collection', false],
    ]);
  });

  it('agente registrado (pré-cadastro) não conclui: retoma na instalação', () => {
    const o = derive([agent()]);
    expect(o.completed).toBe(false);
    expect(o.current).toBe('agent_installed');
    expect(o.steps[1]).toEqual({
      key: 'server_registered',
      done: true,
      at: '2026-12-21T10:00:00.000Z',
    });
  });

  it('agente online com banco cadastrado, sem coleta válida: retoma na primeira coleta', () => {
    const o = derive([withHeartbeat([])], [inst()]);
    expect(o.completed).toBe(false);
    expect(o.current).toBe('first_collection');
  });

  it('agente instalado mas fora do ar: retoma em "agente online"', () => {
    const o = derive(
      [agent({ status: 'offline', enrolledAt: '2026-12-21T10:05:00.000Z' })],
      [inst()],
    );
    expect(o.current).toBe('agent_online');
  });

  it('só a primeira coleta válida conclui, e continua concluído se o agente cair depois', () => {
    const at = '2026-12-21T10:15:00.000Z';
    const o = derive(
      [agent({ status: 'offline', enrolledAt: '2026-12-21T10:05:00.000Z' })],
      [inst({ firstCollectionAt: at, lastCollectionAt: at })],
    );
    expect(o.completed).toBe(true);
    expect(o.completedAt).toBe(at);
    expect(o.current).toBeNull();
  });

  it('agente revogado não conta como registrado, e o banco dele não conta como cadastrado', () => {
    const o = derive(
      [agent({ status: 'revoked', revokedAt: '2026-12-21T11:00:00.000Z' })],
      [inst()],
    );
    expect(o.agents).toEqual([]);
    expect(o.current).toBe('server_registered');
    expect(o.instances[0]!.agentStatus).toBe('revoked');
  });

  it('a menor data entre agentes vale para o passo', () => {
    const o = derive([
      agent({ id: A2, createdAt: '2026-12-21T12:00:00.000Z' }),
      agent({ createdAt: '2026-12-21T08:00:00.000Z' }),
    ]);
    expect(o.steps[1]!.at).toBe('2026-12-21T08:00:00.000Z');
  });
});

describe('status ao vivo por banco (E08-04)', () => {
  it('sem heartbeat: conexão desconhecida, sem erros inventados', () => {
    const s = liveStatus(inst(), agent());
    expect(s.connection).toEqual({ state: 'unknown', error: null });
    expect(s.permissionErrors).toEqual([]);
    expect(s.collectors).toEqual({ ok: 0, error: 0, disabled: 0, starting: 0 });
  });

  it('conexão ok; coletor de outro banco não conta', () => {
    const s = liveStatus(
      inst(),
      withHeartbeat([
        collector(),
        collector({
          id: 'x.y',
          instanceRef: '0193f6a0-1111-7222-8333-000000000099',
          state: 'error',
          lastError: { code: 'CONNECTION_FAILED', message: 'outro banco' },
        }),
      ]),
    );
    expect(s.connection.state).toBe('ok');
    expect(s.collectors.ok).toBe(1);
    expect(s.collectors.error).toBe(0);
  });

  it('falha de login vira conexão com falha e mostra o erro do agente', () => {
    const err = { code: 'AUTH_FAILED', message: 'login recusado' };
    const s = liveStatus(
      inst(),
      withHeartbeat([collector({ state: 'error', lastSuccessAt: null, lastError: err })]),
    );
    expect(s.connection).toEqual({ state: 'failed', error: err });
  });

  it('PERMISSION_DENIED é erro de permissão; PERMISSION_NOT_GRANTED é cobertura parcial', () => {
    const s = liveStatus(
      inst(),
      withHeartbeat([
        collector(),
        collector({
          id: 'sqlserver.query_store',
          state: 'error',
          lastError: { code: 'PERMISSION_DENIED', message: 'sem VIEW SERVER STATE' },
        }),
        collector({
          id: 'sqlserver.table_stats',
          state: 'disabled',
          lastSuccessAt: null,
          lastError: { code: 'PERMISSION_NOT_GRANTED', message: 'cobertura parcial: DB-009' },
        }),
      ]),
    );
    expect(s.permissionErrors).toEqual([
      {
        collector: 'sqlserver.query_store',
        code: 'PERMISSION_DENIED',
        message: 'sem VIEW SERVER STATE',
      },
    ]);
    expect(s.partialCoverage).toEqual([
      {
        collector: 'sqlserver.table_stats',
        code: 'PERMISSION_NOT_GRANTED',
        message: 'cobertura parcial: DB-009',
      },
    ]);
    expect(s.connection.state).toBe('ok');
  });
});

describe('OnboardingService', () => {
  it('lê sob RLS (app.org_id) e deriva; organização inválida → 404', async () => {
    const sql: { text: string; params: unknown[] }[] = [];
    const client = {
      query: async (text: string, params: unknown[] = []) => {
        sql.push({ text, params });
        if (/FROM organizations/.test(text))
          return { rows: [{ created_at: new Date('2026-12-01T00:00:00Z') }] };
        if (/FROM database_instances/.test(text)) {
          return {
            rows: [
              {
                id: I1,
                agent_id: A1,
                name: 'ERP',
                engine: 'sqlserver',
                environment: 'production',
                collection_interval_seconds: null,
                created_at: new Date('2026-12-21T10:10:00Z'),
                first_collection_at: new Date('2026-12-21T10:15:00Z'),
                last_collection_at: new Date('2026-12-21T10:30:00Z'),
              },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as pg.Pool;
    const service = new OnboardingService({
      pool,
      agents: { list: async () => [withHeartbeat([collector()])] },
    });
    const o = await service.get(ORG);
    expect(sql.some((q) => /set_config\('app.org_id'/.test(q.text) && q.params.includes(ORG))).toBe(
      true,
    );
    expect(o.completed).toBe(true);
    expect(o.instances[0]!.lastCollectionAt).toBe('2026-12-21T10:30:00.000Z');
    await expect(service.get('nao-e-uuid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
