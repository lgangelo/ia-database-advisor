import { createLogger } from '@advisor/core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DiagnosticsEvaluator } from './evaluator';
import { DEFAULT_RULE_SET } from './rules';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const INST = '0193f6a0-1111-7222-8333-000000000001';

/** Pool falso: responde pelo texto da consulta e registra tudo o que foi executado. */
function fakePool(readStatus: string, writeStatus: string) {
  const sql: string[] = [];
  const client = {
    query: async (text: string) => {
      sql.push(text);
      if (text.includes('AS org_status')) {
        return {
          rows: [
            {
              org_status: readStatus,
              engine: 'postgresql',
              collection_interval_seconds: 60,
              last_heartbeat: null,
            },
          ],
        };
      }
      if (text.includes('FOR SHARE')) return { rows: [{ status: writeStatus }] };
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sql };
}

function evaluator(pool: pg.Pool) {
  let metricsCalls = 0;
  const ev = new DiagnosticsEvaluator({
    pool,
    metrics: {
      rawSeries: async () => {
        metricsCalls++;
        return [];
      },
    },
    ruleSet: DEFAULT_RULE_SET,
    logger: createLogger({ name: 'teste', level: 'silent' }),
  });
  return { ev, metricsCalls: () => metricsCalls };
}

describe('avaliação e organização encerrada', () => {
  it('org já encerrada na leitura: pula, sem consultar métricas nem gravar', async () => {
    const { pool, sql } = fakePool('closed', 'closed');
    const { ev, metricsCalls } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toEqual({
      status: 'skipped',
      reason: 'organização closed',
    });
    expect(metricsCalls()).toBe(0);
    expect(sql.some((q) => /INSERT INTO findings/.test(q))).toBe(false);
  });

  it('org encerrada entre a leitura e a gravação: a rechecagem na transação impede gravar', async () => {
    const { pool, sql } = fakePool('active', 'closed');
    const { ev, metricsCalls } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toMatchObject({
      status: 'skipped',
    });
    // Uma leitura por janela distinta entre as regras (15 min, 1 h, 6 h…).
    expect(metricsCalls()).toBe(ev.metricLookbacks().size);
    expect(sql.some((q) => /pg_advisory_xact_lock|INSERT INTO findings/.test(q))).toBe(false);
  });

  it('a leitura do banco filtra pela organização explicitamente, além do RLS', async () => {
    const { pool, sql } = fakePool('active', 'active');
    const { ev } = evaluator(pool);
    await expect(ev.evaluateInstance(ORG, INST, Date.now())).resolves.toMatchObject({
      status: 'evaluated',
    });
    expect(sql.find((q) => q.includes('AS org_status'))).toMatch(/d\.organization_id = \$2/);
  });

  it('lê cada métrica pela maior janela entre as regras que a usam', () => {
    const { ev } = evaluator(fakePool('active', 'active').pool);
    const groups = ev.metricLookbacks();
    // 6 h só para o que as regras longas usam (tamanho na DB-005, consultas na DB-007).
    expect(groups.get(6 * 60 * 60_000)).toEqual(
      expect.arrayContaining(['db_database_size_bytes', 'db_statement_duration_ms']),
    );
    expect(groups.get(6 * 60 * 60_000)).not.toContain('db_up');
    // Cada métrica aparece em um grupo só.
    const all = [...groups.values()].flat();
    expect(new Set(all).size).toBe(all.length);
    expect(groups.get(15 * 60_000)).toContain('db_up');
  });
});
