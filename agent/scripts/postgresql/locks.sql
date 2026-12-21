-- coletor: postgresql.locks
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor
-- descricao: sessões esperando lock mantido por outra sessão, por banco. pg_blocking_pids só é
--   chamado para quem já está esperando lock (wait_event_type = 'Lock'), para não pesar.
SELECT d.datname::text AS database,
       (SELECT count(*)
          FROM pg_catalog.pg_stat_activity s
         WHERE s.datname = d.datname
           AND s.wait_event_type = 'Lock'
           AND CASE WHEN s.wait_event_type = 'Lock'
                    THEN cardinality(pg_blocking_pids(s.pid)) > 0
                    ELSE false END)::bigint AS blocked_sessions
  FROM pg_catalog.pg_database d
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY d.datname;
