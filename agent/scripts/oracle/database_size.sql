-- coletor: oracle.database_size
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$DATAFILE, V_$TEMPFILE, V_$CONTAINERS e V_$DATABASE
-- descricao: tamanho alocado por contêiner: arquivos de dados e temporários (os redo logs são da instância
--   e ficam de fora).
SELECT NVL(c.name, d.name) AS database,
       SUM(f.bytes) AS size_bytes
  FROM (SELECT df.con_id, df.bytes FROM v$datafile df
        UNION ALL
        SELECT tf.con_id, tf.bytes FROM v$tempfile tf) f
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = f.con_id
 WHERE f.con_id <> 2
 GROUP BY NVL(c.name, d.name)
