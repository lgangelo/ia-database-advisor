import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { FindingsService } from './findings.service';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const FINDING = '0193f6c2-0000-7000-8000-000000000001';

/** Pool falso que só registra as consultas (defesa em profundidade: filtro explícito). */
function recordingPool() {
  const sql: { text: string; params: unknown[] }[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      sql.push({ text, params });
      return { rows: text.includes('count(*) AS n FROM findings f') ? [{ n: '0' }] : [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sql };
}

const dataQueries = (sql: { text: string }[]) =>
  sql.filter((s) => /\b(FROM|UPDATE) (findings|finding_evidences)\b/.test(s.text));

describe('FindingsService filtra organization_id explicitamente, além do RLS', () => {
  it('lista e contagem', async () => {
    const { pool, sql } = recordingPool();
    const svc = new FindingsService({ pool });
    await svc.list(ORG, { state: 'open', severity: 'HIGH', limit: 10, offset: 0 });
    await svc.counts(ORG);
    const qs = dataQueries(sql);
    expect(qs).toHaveLength(4);
    for (const q of qs as { text: string; params: unknown[] }[]) {
      expect(q.text).toMatch(/organization_id = \$1/);
      expect(q.params[0]).toBe(ORG);
    }
  });

  it('detalhe e mudança de status (achado inexistente → 404, sem vazar)', async () => {
    const { pool, sql } = recordingPool();
    const svc = new FindingsService({ pool });
    await expect(svc.get(ORG, FINDING)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      svc.updateStatus({ orgId: ORG, userId: FINDING }, FINDING, { status: 'ACKNOWLEDGED' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const qs = dataQueries(sql) as { text: string; params: unknown[] }[];
    expect(qs).toHaveLength(2);
    for (const q of qs) {
      expect(q.text).toMatch(/f\.organization_id = \$1/);
      expect(q.text).toMatch(/d\.organization_id = f\.organization_id/);
      expect(q.params).toEqual([ORG, FINDING]);
    }
  });
});
