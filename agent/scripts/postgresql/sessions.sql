-- coletor: postgresql.sessions
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats: sem ele o estado das sessões de outros usuários vem nulo)
-- descricao: sessões ativas por banco (pg_stat_activity, só backends de cliente, sem a do agente),
--   conexões abertas, max_connections e o limite utilizável por um login comum
--   (max_connections − superuser_reserved_connections − reserved_connections; o
--   reserved_connections só existe a partir do 16, e no 15 conta como 0). Não lê o texto das queries.
WITH a AS (
  SELECT s.datname, s.state
    FROM pg_catalog.pg_stat_activity s
   WHERE s.backend_type = 'client backend'
     AND s.pid <> pg_backend_pid()
)
SELECT d.datname::text AS database,
       (SELECT count(*) FROM a WHERE a.datname = d.datname AND a.state = 'active')::bigint AS active_sessions,
       (SELECT count(*) FROM pg_catalog.pg_stat_activity s
         WHERE s.backend_type = 'client backend')::bigint AS connections_total,
       current_setting('max_connections')::bigint AS connections_max,
       current_setting('max_connections')::bigint
         - current_setting('superuser_reserved_connections')::bigint
         - coalesce(current_setting('reserved_connections', true), '0')::bigint AS connections_usable_max
  FROM pg_catalog.pg_database d
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY d.datname;
