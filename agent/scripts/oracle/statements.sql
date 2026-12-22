-- coletor: oracle.statements
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SQLSTATS, V_$CONTAINERS e V_$DATABASE
-- descricao: execuções e tempo total por contêiner, somados de V$SQLSTATS (cursores no shared pool). Nunca
--   lê SQL_TEXT nem SQL_FULLTEXT.
SELECT NVL(c.name, d.name) AS database,
       SUM(s.executions) AS calls,
       SUM(s.elapsed_time) / 1000 AS total_exec_ms
  FROM v$sqlstats s
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = s.con_id
 WHERE s.con_id <> 2
 GROUP BY NVL(c.name, d.name)
