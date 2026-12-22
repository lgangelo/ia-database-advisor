-- coletor: oracle.con_sysstat
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$CON_SYSSTAT, V_$CONTAINERS e V_$DATABASE
-- descricao: contadores por contêiner: transações (commits e rollbacks de usuário) e bytes lidos e gravados
--   em disco.
SELECT NVL(c.name, d.name) AS database,
       SUM(CASE WHEN s.name IN ('user commits', 'user rollbacks') THEN s.value ELSE 0 END) AS transactions,
       SUM(CASE WHEN s.name = 'physical read total bytes' THEN s.value ELSE 0 END) AS read_bytes,
       SUM(CASE WHEN s.name = 'physical write total bytes' THEN s.value ELSE 0 END) AS write_bytes
  FROM v$con_sysstat s
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = s.con_id
 WHERE s.con_id <> 2
   AND s.name IN ('user commits', 'user rollbacks', 'physical read total bytes', 'physical write total bytes')
 GROUP BY NVL(c.name, d.name)
