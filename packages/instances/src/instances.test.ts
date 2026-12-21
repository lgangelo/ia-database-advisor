import { describe, expect, it } from 'vitest';
import { listInstancesOfAgent } from './index';

describe('bancos de um agente', () => {
  it('filtra pelo agente, ignora removidos e devolve no formato do contrato', async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        return {
          rows: [
            {
              id: 'i1',
              agent_id: 'a1',
              name: 'ERP',
              engine: 'sqlserver',
              environment: 'production',
              collection_interval_seconds: null,
              created_at: new Date('2026-12-20T12:00:00Z'),
            },
          ],
        };
      },
    };
    const items = await listInstancesOfAgent(client as never, 'a1');
    expect(seen[0]!.sql).toMatch(/agent_id = \$1 AND deleted_at IS NULL/);
    expect(seen[0]!.params).toEqual(['a1']);
    expect(items).toEqual([
      {
        id: 'i1',
        agentId: 'a1',
        name: 'ERP',
        engine: 'sqlserver',
        environment: 'production',
        collectionIntervalSeconds: null,
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ]);
  });
});
