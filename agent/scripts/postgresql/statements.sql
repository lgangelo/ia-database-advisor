-- coletor: postgresql.statements
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats); extensão pg_stat_statements já instalada pelo cliente
-- descricao: chamadas e tempo total de execução por banco, só comandos de nível superior.
--   pg_stat_statements(false) não lê o arquivo de textos: nenhuma query sai daqui.
--   O marcador antes de .pg_stat_statements é trocado pelo schema da extensão, entre aspas.
SELECT d.datname::text AS database,
       sum(s.calls)::float8 AS calls,
       sum(s.total_exec_time)::float8 AS total_exec_ms
  FROM @pgss_schema@.pg_stat_statements(false) s
  JOIN pg_catalog.pg_database d ON d.oid = s.dbid
 WHERE s.toplevel
 GROUP BY d.datname
 ORDER BY d.datname;
