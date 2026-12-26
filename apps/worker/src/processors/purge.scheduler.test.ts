import 'reflect-metadata';
import { Writable } from 'node:stream';
import { createLogger } from '@advisor/core';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerConfig } from '../config';
import { OrganizationPurgeScheduler, PENDING_MIGRATION_RETRY_MS } from './purge.scheduler';

function capturingLogger() {
  const lines: { level: number; msg: string }[] = [];
  const logger = createLogger({
    name: 'teste',
    destination: new Writable({
      write: (chunk: Buffer, _e, cb) => {
        lines.push(JSON.parse(chunk.toString()) as { level: number; msg: string });
        cb();
      },
    }),
  });
  return { logger, lines };
}

/** Pool falso: cada chamada a query consome a próxima resposta da lista. */
function fakePool(responses: (Error | string[])[]) {
  const calls: unknown[][] = [];
  const pool = {
    query: async (...args: unknown[]) => {
      calls.push(args);
      const next = responses.shift() ?? [];
      if (next instanceof Error) throw next;
      return { rows: next.map((organization_id) => ({ organization_id })) };
    },
    end: async () => {},
  };
  return { pool: pool as unknown as pg.Pool, calls };
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const config = loadWorkerConfig({
  REDIS_URL: 'redis://redis:6379',
  DATABASE_URL: 'postgres://u:p@db/x',
});

afterEach(() => {
  vi.useRealTimers();
});

describe('prazo das estatísticas (VM_RETENTION)', () => {
  const days = (VM_RETENTION?: string) =>
    loadWorkerConfig({ REDIS_URL: 'redis://redis:6379', VM_RETENTION }).VM_RETENTION;

  it('lê o mesmo formato do VictoriaMetrics, em dias', () => {
    expect(days()).toBe(30);
    expect(['45d', '2w', '1y', '36h', '1h', '2', '1.5M'].map(days)).toEqual([
      45, 14, 365, 1, 1, 62, 46,
    ]);
  });

  it('valor que não entende impede a partida, em vez de guardar por mais tempo', () => {
    for (const bad of ['30 dias', '-1d', '0d', '30x'])
      expect(() => days(bad)).toThrow('VM_RETENTION');
  });
});

describe('expurgo de organizações encerradas', () => {
  it('se a migration ainda não rodou, avisa e tenta de novo em instantes', async () => {
    vi.useFakeTimers();
    const { logger, lines } = capturingLogger();
    const scheduler = new OrganizationPurgeScheduler(config, logger);
    const { pool, calls } = fakePool([
      pgError('42883', 'function advisor.purge_closed_organizations(integer) does not exist'),
      [],
    ]);

    scheduler.start(pool);
    await vi.waitFor(() => expect(lines.some((l) => l.msg.includes('aguardando'))).toBe(true));
    expect(lines.some((l) => l.msg === 'falha no expurgo de organizações')).toBe(false);

    await vi.advanceTimersByTimeAsync(PENDING_MIGRATION_RETRY_MS);
    await vi.waitFor(() =>
      expect(lines.some((l) => l.msg === 'expurgo de organizações verificado')).toBe(true),
    );
    // Depois do expurgo de organizações, o de recibos de telemetria vencidos.
    // Por último, sessões e códigos vencidos, e os textos de consultas (prazo de VM_RETENTION).
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[2]?.[0]).toContain('purge_expired_ingestion_batches');
    expect(calls[3]?.[0]).toContain('purge_expired_auth');
    expect(calls[4]?.[0]).toContain('purge_expired_query_texts');
    expect(calls[4]?.[1]).toEqual([30, 10_000]);
    expect(calls[0]?.[0]).toContain('$1::int');
    await scheduler.onApplicationShutdown();
  });

  it('outros erros são registrados como falha', async () => {
    const { logger, lines } = capturingLogger();
    const scheduler = new OrganizationPurgeScheduler(config, logger);
    const { pool } = fakePool([pgError('28P01', 'password authentication failed')]);

    scheduler.start(pool);
    await scheduler.runOnce();
    await vi.waitFor(() =>
      expect(lines.some((l) => l.msg === 'falha no expurgo de organizações')).toBe(true),
    );
    await scheduler.onApplicationShutdown();
  });

  it('registra as organizações apagadas', async () => {
    const { logger, lines } = capturingLogger();
    const scheduler = new OrganizationPurgeScheduler(config, logger);
    const { pool } = fakePool([['0190f000-0000-7000-8000-000000000001']]);

    scheduler.start(pool);
    await vi.waitFor(() =>
      expect(lines.some((l) => l.msg === 'organizações encerradas apagadas')).toBe(true),
    );
    await scheduler.onApplicationShutdown();
  });

  it('para cada organização apagada, apaga séries e chaves Redis e audita', async () => {
    const { logger, lines } = capturingLogger();
    const scheduler = new OrganizationPurgeScheduler(config, logger);
    const ids = ['0190f000-0000-7000-8000-000000000001', '0190f000-0000-7000-8000-000000000002'];
    const { pool, calls } = fakePool([ids]);
    const deleted: string[] = [];
    const scanned: string[] = [];
    scheduler.start(pool, {
      series: { deleteOrganizationSeries: async (id) => void deleted.push(id) },
      redis: {
        scan: async (_c, _m, pattern) => {
          scanned.push(pattern);
          return ['0', []];
        },
        unlink: async () => 0,
      },
    });
    await vi.waitFor(() =>
      expect(lines.some((l) => l.msg === 'expurgo de organizações verificado')).toBe(true),
    );
    expect(deleted).toEqual(ids);
    expect(scanned).toEqual(ids.map((id) => `adv:${id}:*`));
    const audits = calls.filter((c) => String(c[0]).includes('INSERT INTO audit_logs'));
    expect(audits).toHaveLength(2);
    await scheduler.onApplicationShutdown();
  });
});
