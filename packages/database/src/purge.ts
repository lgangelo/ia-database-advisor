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

/**
 * Apaga o texto das consultas que não aparecem nas estatísticas há mais de `days` dias (T-179).
 * Regra na função SQL `advisor.purge_expired_query_texts` (migration 0020). Em fatias, como os recibos.
 */
export async function purgeExpiredQueryTexts(
  pool: Pick<pg.Pool, 'query'>,
  days: number,
  limit = 10_000,
  maxSlices = 200,
): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxSlices; i += 1) {
    const { rows } = await pool.query<{ n: number }>(
      'SELECT advisor.purge_expired_query_texts($1::int, $2::int) AS n',
      [days, limit],
    );
    const n = Number(rows[0]?.n ?? 0);
    total += n;
    if (n < limit) break;
  }
  return total;
}

export interface ExpiredAuthPurge {
  sessions: number;
  emailCodes: number;
  passwordCodes: number;
}

/**
 * Apaga sessões e códigos (e-mail e senha) vencidos há mais de 30 dias (P-37). Regra e prazo na
 * função SQL `advisor.purge_expired_auth` (migration 0015). Em fatias, como os recibos.
 */
export async function purgeExpiredAuth(
  pool: Pick<pg.Pool, 'query'>,
  limit = 10_000,
  maxSlices = 200,
): Promise<ExpiredAuthPurge> {
  const total: ExpiredAuthPurge = { sessions: 0, emailCodes: 0, passwordCodes: 0 };
  for (let i = 0; i < maxSlices; i += 1) {
    const { rows } = await pool.query<{
      sessions: number;
      email_codes: number;
      password_codes: number;
    }>('SELECT sessions, email_codes, password_codes FROM advisor.purge_expired_auth($1::int)', [
      limit,
    ]);
    const r = rows[0];
    if (!r) break;
    total.sessions += r.sessions;
    total.emailCodes += r.email_codes;
    total.passwordCodes += r.password_codes;
    if (Math.max(r.sessions, r.email_codes, r.password_codes) < limit) break;
  }
  return total;
}
