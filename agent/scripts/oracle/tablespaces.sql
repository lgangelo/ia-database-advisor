-- coletor: oracle.tablespaces
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em CDB_TABLESPACE_USAGE_METRICS, CDB_TABLESPACES, V_$CONTAINERS e V_$DATABASE
-- descricao: uso das tablespaces em relação ao tamanho máximo (com autoextend) e bytes usados, por contêiner.
--   Só tablespaces PERMANENT: TEMP (espaço reaproveitado) e UNDO (cheio por retenção, o que é normal)
--   ficam fora e não ocupam vaga. Só as 20 mais cheias por contêiner: teto de séries
--   (OBJECT_SERIES_PER_DATABASE, T-99).
SELECT database, tablespace_name, used_percent, used_bytes
  FROM (SELECT NVL(c.name, d.name) AS database,
               m.tablespace_name AS tablespace_name,
               m.used_percent AS used_percent,
               m.used_space * t.block_size AS used_bytes,
               ROW_NUMBER() OVER (PARTITION BY m.con_id ORDER BY m.used_percent DESC, m.tablespace_name) AS rn
          FROM cdb_tablespace_usage_metrics m
          JOIN cdb_tablespaces t
            ON t.con_id = m.con_id
           AND t.tablespace_name = m.tablespace_name
         CROSS JOIN v$database d
          LEFT JOIN v$containers c
            ON c.con_id = m.con_id
         WHERE m.con_id <> 2
           AND t.contents = 'PERMANENT')
 WHERE rn <= 20
 ORDER BY database, rn
