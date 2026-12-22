-- coletor: oracle.containers
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$CONTAINERS e V_$DATABASE
-- descricao: contêineres coletados (CDB$ROOT e PDBs abertas, sem a PDB$SEED) ou, num banco não-CDB, o próprio
--   banco. Vira o rótulo database das métricas.
SELECT NVL(c.name, d.name) AS database,
       NVL(c.con_id, 0) AS con_id
  FROM v$database d
  LEFT JOIN v$containers c
    ON c.con_id <> 2
 ORDER BY NVL(c.con_id, 0)
