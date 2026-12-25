import { createLogger, FixedClock } from '@advisor/core';
import {
  EntitlementService,
  pilotPolicyFromConfig,
  StaticPolicySource,
} from '@advisor/entitlements';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  BlockingService,
  IngestionService,
  MemoryCounterStore,
  MemoryMetricsWriter,
  MemorySeriesLimiter,
} from './index';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const agent = { agentId: '0193f6c2-0000-7000-8000-0000000000a1', orgId: ORG };
const INSTANCE = '0193f6a0-1111-7222-8333-444455556666';
const OTHER = '0193f6a0-1111-7222-8333-999999999999';
const AT = '2026-12-20T14:00:00Z';
const session = {
  sessionId: '4242',
  user: 'app_vendas',
  program: 'Fechamento',
  transactionOpenMs: 540_000,
  idleInTransaction: true,
  blockedCount: 4,
};

function setup() {
  const calls: { text: string; params: unknown[] }[] = [];
  const logs: string[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      if (/deleted_at IS NOT NULL/.test(text)) return { rows: [] };
      if (/INSERT INTO ingestion_batches/.test(text)) return { rows: [{ batch_id: params[1] }] };
      if (/^SELECT[^]*FROM database_instances/.test(text)) {
        return {
          rows: [
            {
              id: INSTANCE,
              engine: 'postgresql',
              environment: 'production',
              created_at: new Date(AT),
            },
          ],
        };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const clock = new FixedClock('2026-12-20T14:01:00Z');
  const service = new IngestionService({
    pool: { connect: async () => client } as unknown as pg.Pool,
    clock,
    logger: createLogger({
      name: 'teste',
      level: 'trace',
      destination: { write: (l: string) => void logs.push(l) },
    } as never),
    entitlements: new EntitlementService(new StaticPolicySource(pilotPolicyFromConfig(undefined))),
    writer: new MemoryMetricsWriter(),
    counters: new MemoryCounterStore(() => clock.now().getTime()),
    series: new MemorySeriesLimiter(),
  });
  const stored = () => calls.filter((c) => /INSERT INTO blocking_snapshots/.test(c.text));
  return { service, stored, logs };
}

const batch = (blocking?: unknown) => ({
  schemaVersion: 1,
  batchId: '0193f6c3-aaaa-7bbb-8ccc-dddddddddddd',
  sentAt: AT,
  agentVersion: '0.2.0',
  items: [
    {
      instanceRef: INSTANCE,
      collector: 'postgresql.locks',
      collectedAt: AT,
      metrics: [
        {
          name: 'db_blocked_sessions',
          type: 'gauge',
          value: 4,
          unit: 'sessions',
          labels: { database: 'erp' },
        },
      ],
    },
  ],
  ...(blocking === undefined ? {} : { blocking }),
});
const snapshot = (over = {}) => ({
  instanceRef: INSTANCE,
  collectedAt: AT,
  sessions: [session],
  ...over,
});

describe('ingestão de quem causa o bloqueio (T-123)', () => {
  it('grava a foto com agente e organização da assinatura, e não conta como amostra', async () => {
    const { service, stored, logs } = setup();
    const res = await service.ingest(agent, batch([snapshot()]));
    expect(res).toMatchObject({ samples: 1, droppedSamples: 0 });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]!.params).toEqual([
      INSTANCE,
      agent.agentId,
      ORG,
      new Date(AT),
      JSON.stringify([session]),
    ]);
    expect(logs.join('')).not.toMatch(/app_vendas|Fechamento/);
  });

  it('agente antigo, sem o campo: nada é gravado', async () => {
    const { service, stored } = setup();
    await service.ingest(agent, batch());
    expect(stored()).toHaveLength(0);
  });

  it('banco que não é do agente recusa o lote', async () => {
    const { service, stored } = setup();
    await expect(
      service.ingest(agent, batch([snapshot({ instanceRef: OTHER })])),
    ).rejects.toMatchObject({ code: 'TELEMETRY_UNKNOWN_INSTANCE' });
    expect(stored()).toHaveLength(0);
  });

  it('foto no futuro ou com texto de consulta é recusada', async () => {
    for (const bad of [
      snapshot({ collectedAt: '2026-12-20T15:00:00Z' }),
      snapshot({ sessions: [{ ...session, query: 'SELECT 1' }] }),
    ]) {
      const { service, stored } = setup();
      await expect(service.ingest(agent, batch([bad]))).rejects.toMatchObject({
        code: 'TELEMETRY_INVALID',
      });
      expect(stored()).toHaveLength(0);
    }
  });
});

describe('leitura da última foto', () => {
  const read = (rows: unknown[]) => {
    const client = {
      query: async (text: string) => ({ rows: /blocking_snapshots/.test(text) ? rows : [] }),
      release: () => undefined,
    };
    return new BlockingService({ pool: { connect: async () => client } as unknown as pg.Pool });
  };
  it('banco com foto, sem foto e inexistente', async () => {
    const at = new Date(AT);
    expect(await read([{ collected_at: at, sessions: [session] }]).latest(ORG, INSTANCE)).toEqual({
      snapshot: { collectedAt: at.toISOString(), sessions: [session] },
    });
    expect(await read([{ collected_at: null, sessions: null }]).latest(ORG, INSTANCE)).toEqual({
      snapshot: null,
    });
    await expect(read([]).latest(ORG, INSTANCE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read([]).latest(ORG, 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
