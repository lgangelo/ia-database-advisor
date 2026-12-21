import { createLogger } from '@advisor/core';
import { VictoriaMetricsAdmin } from '@advisor/telemetry';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  type OrganizationKeyStore,
  purgeOrganizationExternalData,
  purgeOrganizationKeys,
} from './org-data-purge';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const OTHER = '0193f6c2-0000-7000-8000-00000000000b';
const logger = createLogger({ name: 'teste', level: 'silent' });

/** VictoriaMetrics falso: registra as chamadas e responde com o status pedido. */
function fakeVm(status = 204) {
  const calls: { url: string; method?: string; body: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: String(init?.body) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { admin: new VictoriaMetricsAdmin('http://vm:8428/', 1000, fetchImpl), calls };
}

/** Redis falso com SCAN paginado (2 chaves por página) sobre um conjunto de chaves. */
function fakeRedis(keys: string[]): OrganizationKeyStore & { keys: Set<string> } {
  const set = new Set(keys);
  // Como o SCAN real, a varredura não pula chaves quando outras são removidas no meio.
  let snapshot: string[] = [];
  return {
    keys: set,
    scan: async (cursor, _m, pattern) => {
      const prefix = pattern.slice(0, -1);
      if (cursor === '0') snapshot = [...set].filter((k) => k.startsWith(prefix)).sort();
      const all = snapshot;
      const start = Number(cursor);
      const page = all.slice(start, start + 2);
      const next = start + 2 >= all.length ? '0' : String(start + 2);
      return [next, page];
    },
    unlink: async (...ks) => ks.filter((k) => set.delete(k)).length,
  };
}

function auditPool() {
  const inserts: unknown[][] = [];
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      inserts.push(params);
      return { rows: [] };
    },
  } as unknown as Pick<pg.Pool, 'query'>;
  return { pool, inserts };
}

describe('expurgo dos dados externos de uma organização apagada (D-12)', () => {
  it('VictoriaMetrics: delete_series só com o organization_id da organização', async () => {
    const { admin, calls } = fakeVm();
    await admin.deleteOrganizationSeries(ORG);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://vm:8428/api/v1/admin/tsdb/delete_series');
    expect(calls[0]!.method).toBe('POST');
    expect(new URLSearchParams(calls[0]!.body).getAll('match[]')).toEqual([
      `{organization_id="${ORG}"}`,
    ]);
    await expect(admin.deleteOrganizationSeries('x"}|{a="')).rejects.toThrow(/inválida/);
    expect(calls).toHaveLength(1);
  });

  it('Redis: apaga todas as chaves adv:{orgId}:* em várias páginas e nada de outra organização', async () => {
    const redis = fakeRedis([
      `adv:${ORG}:agent-nonce:a:1`,
      `adv:${ORG}:agent-nonce:a:2`,
      `adv:${ORG}:series:i:2026-12-21`,
      `adv:${ORG}:telemetry-batches:a`,
      `adv:${OTHER}:series:i:2026-12-21`,
      'adv:email:wait',
    ]);
    await expect(purgeOrganizationKeys(redis, ORG)).resolves.toBe(4);
    expect([...redis.keys].sort()).toEqual([`adv:${OTHER}:series:i:2026-12-21`, 'adv:email:wait']);
  });

  it('audita o resultado; falha no VictoriaMetrics não impede o Redis e fica registrada', async () => {
    const { admin } = fakeVm(500);
    const redis = fakeRedis([`adv:${ORG}:series:i:d`]);
    const { pool, inserts } = auditPool();
    const out = await purgeOrganizationExternalData({ pool, logger, series: admin, redis }, ORG);
    expect(out).toEqual({ series: 'failed', redisKeys: 1 });
    expect(inserts).toHaveLength(1);
    const params = inserts[0]!;
    expect(params).toContain('organization.external_data_purged');
    expect(params).toContain(ORG);
    expect(params[1]).toBeNull();
    expect(JSON.parse(String(params.at(-1)))).toEqual({
      series: 'failed',
      redis: 'deleted',
      redisKeys: 1,
    });
  });

  it('sem VictoriaMetrics configurado: registra "skipped" em vez de fingir que apagou', async () => {
    const { pool, inserts } = auditPool();
    const out = await purgeOrganizationExternalData({ pool, logger }, ORG);
    expect(out).toEqual({ series: 'skipped', redisKeys: null });
    expect(JSON.parse(String(inserts[0]!.at(-1)))).toMatchObject({
      series: 'skipped',
      redis: 'skipped',
    });
  });
});
