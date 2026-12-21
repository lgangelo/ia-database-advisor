-- coletor: postgresql.sessions
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats: sem ele o estado das sessões de outros usuários vem nulo)
-- descricao: sessões ativas por banco (pg_stat_activity, só backends de cliente, sem a do agente),
--   conexões abertas e max_connections. Não lê o texto das queries.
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
       current_setting('max_connections')::bigint AS connections_max
  FROM pg_catalog.pg_database d
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY d.datname;
