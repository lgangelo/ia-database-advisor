-- coletor: postgresql.stat_database
-- versao_minima: 15
-- escopo: instancia
-- permissoes: nenhuma além de LOGIN (pg_stat_database é legível por todos)
-- descricao: contadores de pg_stat_database por banco: transações (commit + rollback), blocos
--   lidos fora do shared_buffers e achados nele, deadlocks; bytes lidos = blks_read × block_size
SELECT s.datname::text AS database,
       (s.xact_commit + s.xact_rollback)::float8 AS transactions,
       s.blks_read::float8 AS blks_read,
       s.blks_hit::float8 AS blks_hit,
       (s.blks_read * current_setting('block_size')::bigint)::float8 AS read_bytes,
       s.deadlocks::float8 AS deadlocks
  FROM pg_catalog.pg_stat_database s
  JOIN pg_catalog.pg_database d ON d.oid = s.datid
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY s.datname;
