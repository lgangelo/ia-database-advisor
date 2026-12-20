import type pg from 'pg';

/**
 * Apaga de vez as organizações encerradas cujo prazo venceu (E01-23, DECISIONS D-12).
 * Toda a regra fica na função SQL `advisor.purge_closed_organizations` (migration 0003): ela roda
 * como dona das tabelas e as políticas RLS só deixam apagar organização encerrada e vencida.
 * O papel da aplicação continua sem DELETE. Seguro de chamar em vários workers ao mesmo tempo.
 */
export async function purgeClosedOrganizations(pool: pg.Pool, limit = 100): Promise<string[]> {
  const { rows } = await pool.query<{ organization_id: string }>(
    'SELECT organization_id FROM advisor.purge_closed_organizations($1::int)',
    [limit],
  );
  return rows.map((r) => r.organization_id);
}
