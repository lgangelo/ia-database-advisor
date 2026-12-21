-- coletor: postgresql.query_stats
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats); extensão pg_stat_statements já instalada pelo cliente
-- descricao: acumulados por consulta para a regressão SQL (DB-007): execuções, tempo de execução e
--   leituras lógicas (blocos de shared buffers lidos ou achados no cache), só comandos de nível
--   superior, pelo queryid. pg_stat_statements(false) não lê o arquivo de textos: o texto da
--   consulta nunca sai daqui. Só as 100 de maior tempo acumulado por banco; o agente envia as 20
--   de maior tempo no intervalo (T-101). O marcador é trocado pelo schema da extensão.
WITH s AS (
    SELECT d.datname::text AS database,
           s.queryid::text AS query_id,
           sum(s.calls)::float8 AS calls,
           sum(s.total_exec_time)::float8 AS total_exec_ms,
           sum(s.shared_blks_hit + s.shared_blks_read)::float8 AS logical_reads
      FROM @pgss_schema@.pg_stat_statements(false) s
      JOIN pg_catalog.pg_database d ON d.oid = s.dbid
     WHERE s.toplevel
       AND s.queryid IS NOT NULL
     GROUP BY d.datname, s.queryid
), r AS (
    SELECT s.*, row_number() OVER (PARTITION BY s.database ORDER BY s.total_exec_ms DESC, s.query_id) AS rn
      FROM s
)
SELECT database, query_id, calls, total_exec_ms, logical_reads
  FROM r
 WHERE rn <= 100
 ORDER BY database, rn;
