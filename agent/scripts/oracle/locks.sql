-- coletor: oracle.locks
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$LOCK, V_$CONTAINERS e V_$DATABASE
-- descricao: sessões esperando um lock (REQUEST > 0 em V$LOCK) por contêiner.
SELECT NVL(c.name, d.name) AS database,
       COUNT(DISTINCT l.sid) AS blocked
  FROM v$lock l
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = l.con_id
 WHERE l.request > 0
   AND l.con_id <> 2
 GROUP BY NVL(c.name, d.name)
