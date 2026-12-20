import pg from 'pg';

/** Schema onde vivem todas as tabelas da aplicação. `public` fica só para extensões (citext). */
export const APP_SCHEMA = 'advisor';

export interface PoolOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  max?: number;
  applicationName?: string;
}

/** Pool com search_path fixo (`advisor, public`) em toda conexão. */
export function createPool(opts: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    ...opts,
    application_name: opts.applicationName ?? 'advisor',
    options: `-c search_path=${APP_SCHEMA},public`,
  });
  // Erros de conexões ociosas não podem derrubar o processo; quem usa o pool recebe o erro na próxima query.
  pool.on('error', () => undefined);
  return pool;
}
