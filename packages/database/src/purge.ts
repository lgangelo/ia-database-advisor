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

/**
 * Apaga recibos de lotes de telemetria com mais de 7 dias (servem só para idempotência).
 * Regra na função SQL `advisor.purge_expired_ingestion_batches` (migration 0004). Apaga em fatias,
 * cada uma na própria transação, até acabar: uma fatia só por rodada não acompanharia a chegada
 * de lotes com algumas centenas de agentes. O teto de fatias devolve a vez aos outros expurgos.
 */
export async function purgeExpiredIngestionBatches(
  pool: Pick<pg.Pool, 'query'>,
  limit = 10_000,
  maxSlices = 200,
): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxSlices; i += 1) {
    const { rows } = await pool.query<{ n: number }>(
      'SELECT advisor.purge_expired_ingestion_batches($1::int) AS n',
      [limit],
    );
    const n = Number(rows[0]?.n ?? 0);
    total += n;
    if (n < limit) break;
  }
  return total;
}
