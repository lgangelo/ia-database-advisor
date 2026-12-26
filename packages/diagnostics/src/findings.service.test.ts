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

  it('contagem por banco (painel global): filtro explícito e soma por severidade', async () => {
    const I1 = '0193f6a0-1111-7222-8333-000000000001';
    const I2 = '0193f6a0-1111-7222-8333-000000000002';
    const sql: { text: string; params: unknown[] }[] = [];
    const client = {
      query: async (text: string, params: unknown[] = []) => {
        sql.push({ text, params });
        return text.includes('GROUP BY instance_id, severity')
          ? {
              rows: [
                { instance_id: I1, severity: 'CRITICAL', n: '1' },
                { instance_id: I1, severity: 'LOW', n: '2' },
                { instance_id: I2, severity: 'HIGH', n: '4' },
              ],
            }
          : { rows: [] };
      },
      release: () => undefined,
    };
    const svc = new FindingsService({
      pool: { connect: async () => client } as unknown as pg.Pool,
    });
    const by = await svc.countsByInstance(ORG);
    expect(by.get(I1)).toEqual({
      open: 3,
      bySeverity: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 2, INFO: 0 },
    });
    expect(by.get(I2)?.open).toBe(4);
    const q = dataQueries(sql) as { text: string; params: unknown[] }[];
    expect(q).toHaveLength(1);
    expect(q[0]!.text).toMatch(/organization_id = \$1 AND status <> 'RESOLVED'/);
    expect(q[0]!.params).toEqual([ORG]);
  });

  it('problema do servidor: fora da conta do banco, por agente, e no filtro do banco (T-148)', async () => {
    const { pool, sql } = recordingPool();
    const svc = new FindingsService({ pool });
    await svc.countsByInstance(ORG);
    await svc.countsByServer(ORG);
    await svc.list(ORG, { state: 'open', instanceId: FINDING, limit: 10, offset: 0 });
    await svc.list(ORG, { state: 'open', agentId: FINDING, limit: 10, offset: 0 });
    const qs = dataQueries(sql) as { text: string; params: unknown[] }[];
    expect(qs).toHaveLength(6);
    expect(qs[0]!.text).toMatch(/NOT rule_id IN \('DB-014', 'DB-015'\)/);
    expect(qs[1]!.text).toMatch(/GROUP BY d\.agent_id/);
    for (const q of qs) expect(q.params[0]).toBe(ORG);
    // A ida ao servidor e aos outros bancos dele também fica dentro da organização.
    for (const q of qs.slice(2, 4)) {
      expect(q.text).toMatch(/me\.organization_id = s\.organization_id/);
      expect(q.text).toMatch(/me\.organization_id = \$1 AND me\.id = \$2/);
    }
    for (const q of qs.slice(4)) {
      expect(q.text).toMatch(/s\.organization_id = \$1 AND s\.agent_id = \$2/);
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
