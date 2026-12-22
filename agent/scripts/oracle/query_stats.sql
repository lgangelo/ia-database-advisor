-- coletor: oracle.query_stats
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SQLSTATS, V_$CONTAINERS e V_$DATABASE
-- descricao: acumulados por consulta para a regressão SQL (DB-007), pelo SQL_ID: execuções, tempo, CPU e
--   leituras lógicas (buffer gets). Nunca lê SQL_TEXT nem SQL_FULLTEXT. Só as 100 de maior tempo
--   acumulado por contêiner; o agente envia as 20 de maior tempo no intervalo (T-101).
SELECT database, query_id, calls, total_elapsed_ms, total_cpu_ms, logical_reads
  FROM (SELECT NVL(c.name, d.name) AS database,
               s.sql_id AS query_id,
               SUM(s.executions) AS calls,
               SUM(s.elapsed_time) / 1000 AS total_elapsed_ms,
               SUM(s.cpu_time) / 1000 AS total_cpu_ms,
               SUM(s.buffer_gets) AS logical_reads,
               ROW_NUMBER() OVER (PARTITION BY NVL(c.name, d.name)
                                  ORDER BY SUM(s.elapsed_time) DESC, s.sql_id) AS rn
          FROM v$sqlstats s
         CROSS JOIN v$database d
          LEFT JOIN v$containers c
            ON c.con_id = s.con_id
         WHERE s.con_id <> 2
         GROUP BY NVL(c.name, d.name), s.sql_id)
 WHERE rn <= 100
 ORDER BY database, rn
