-- coletor: oracle.sysstat
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SYSSTAT e V_$OSSTAT
-- descricao: contadores da instância: leituras lógicas e físicas (acerto de cache no intervalo), deadlocks de
--   enqueue, CPU usada (centésimos de segundo) e número de CPUs.
SELECT s.name AS name,
       s.value AS value
  FROM v$sysstat s
 WHERE s.name IN ('session logical reads', 'physical reads', 'physical reads direct',
                  'physical reads direct (lob)', 'enqueue deadlocks', 'CPU used by this session')
UNION ALL
SELECT o.stat_name,
       o.value
  FROM v$osstat o
 WHERE o.stat_name = 'NUM_CPUS'
