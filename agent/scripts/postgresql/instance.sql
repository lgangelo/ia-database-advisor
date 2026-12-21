-- coletor: postgresql.instance
-- versao_minima: 15
-- escopo: instancia
-- permissoes: nenhuma além de LOGIN e CONNECT no banco da conexão
-- descricao: versão, papel de monitoramento, réplica ou primário, limites e extensão
--   pg_stat_statements (só lê se já existe; o agente nunca instala extensão)
SELECT current_setting('server_version_num')::int AS server_version_num,
       current_setting('server_version') AS server_version,
       current_user::text AS login,
       r.rolsuper AS superuser,
       pg_has_role(current_user, 'pg_monitor', 'USAGE') AS pg_monitor,
       pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS pg_read_all_stats,
       pg_is_in_recovery() AS in_recovery,
       current_database()::text AS database,
       current_setting('max_connections')::bigint AS max_connections,
       current_setting('block_size')::bigint AS block_size,
       (SELECT n.nspname::text
          FROM pg_catalog.pg_extension e
          JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname = 'pg_stat_statements') AS pgss_schema,
       (SELECT e.extversion::text
          FROM pg_catalog.pg_extension e
         WHERE e.extname = 'pg_stat_statements') AS pgss_version
  FROM pg_catalog.pg_roles r
 WHERE r.rolname = current_user;
