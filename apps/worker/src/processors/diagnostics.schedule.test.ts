import 'reflect-metadata';
import { createLogger } from '@advisor/core';
import { MetricsRegistry, QueueMetrics } from '@advisor/monitoring';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../config';
import {
  SCHEDULE_PAGE,
  scheduleEvaluations,
  windowEndFor,
  type DiagnosticsQueue,
} from './diagnostics.schedule';
import { DiagnosticsWorker } from './diagnostics.worker';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const INST_1 = '0193f6a0-1111-7222-8333-000000000001';
const INST_2 = '0193f6a0-1111-7222-8333-000000000002';

function fakeQueue() {
  const added: { name: string; data: unknown; jobId?: string }[] = [];
  const queue: DiagnosticsQueue = {
    add: async (name, data, opts) => void added.push({ name, data, jobId: opts?.jobId }),
  };
  return { queue, added };
}

const pool = (rows: unknown[]) =>
  ({ query: async (sql: string) => ({ rows, sql }) }) as unknown as Pick<pg.Pool, 'query'>;

describe('agendador de diagnósticos', () => {
  it('janela alinhada ao intervalo, descontado o atraso de ingestão', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 50);
    expect(new Date(windowEndFor(now, 60_000, 30_000)).toISOString()).toBe(
      '2026-12-20T12:00:00.000Z',
    );
    expect(new Date(windowEndFor(now, 60_000, 60_000)).toISOString()).toBe(
      '2026-12-20T11:59:00.000Z',
    );
  });

  it('um job por banco, com job id determinístico (banco + janela)', async () => {
    const { queue, added } = fakeQueue();
    const n = await scheduleEvaluations(
      pool([
        { organization_id: ORG, instance_id: INST_1 },
        { organization_id: ORG, instance_id: INST_2 },
      ]),
      queue,
      {
        nowMs: Date.UTC(2026, 11, 20, 12, 0, 50),
        intervalMs: 60_000,
        lagMs: 30_000,
        ruleSetVersion: 4,
      },
    );
    expect(n).toBe(2);
    expect(added[0]).toEqual({
      name: 'evaluate',
      data: {
        orgId: ORG,
        instanceId: INST_1,
        windowEnd: '2026-12-20T12:00:00.000Z',
        ruleSetVersion: 4,
      },
      jobId: `diag-${INST_1}-${Date.UTC(2026, 11, 20, 12, 0, 0)}`,
    });
    // Mesma rodada em outra réplica → mesmos ids (o BullMQ ignora o repetido).
    const again = fakeQueue();
    await scheduleEvaluations(pool([{ organization_id: ORG, instance_id: INST_1 }]), again.queue, {
      nowMs: Date.UTC(2026, 11, 20, 12, 0, 59),
      intervalMs: 60_000,
      lagMs: 30_000,
      ruleSetVersion: 4,
    });
    expect(again.added[0]?.jobId).toBe(added[0]?.jobId);
  });

  it('mais bancos que uma página: pede as próximas até acabar, sem deixar nenhum de fora', async () => {
    const id = (n: number) => `0193f6a0-1111-7222-8333-${String(n).padStart(12, '0')}`;
    const all = Array.from({ length: SCHEDULE_PAGE * 2 + 5 }, (_, i) => id(i + 1));
    const paged = {
      query: async (_sql: string, [limit, after]: [number, string | null]) => ({
        rows: all
          .filter((i) => after === null || i > after)
          .slice(0, limit)
          .map((instance_id) => ({ organization_id: ORG, instance_id })),
      }),
    } as unknown as Pick<pg.Pool, 'query'>;
    const { queue, added } = fakeQueue();
    const opts = { nowMs: Date.now(), intervalMs: 60_000, lagMs: 0, ruleSetVersion: 4 };
    expect(await scheduleEvaluations(paged, queue, opts)).toBe(all.length);
    expect(new Set(added.map((a) => a.jobId)).size).toBe(all.length);
  });

  it('sem DATABASE_URL ou VICTORIAMETRICS_URL fica desligado, sem conectar em nada', async () => {
    const worker = new DiagnosticsWorker(
      loadWorkerConfig({ REDIS_URL: 'redis://redis:6379', DATABASE_URL: 'postgres://u:p@db/x' }),
      createLogger({ name: 'teste', level: 'silent' }),
      new QueueMetrics(new MetricsRegistry()),
    );
    await worker.onApplicationBootstrap();
    await expect(worker.scheduleOnce()).resolves.toBeUndefined();
    await worker.beforeApplicationShutdown();
    await worker.onApplicationShutdown();
  });
});
