-- coletor: oracle.waits
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SYSTEM_EVENT
-- descricao: tempo de espera acumulado desde o início da instância por classe de espera do Oracle, sem a
--   classe Idle. O agente traduz as classes para o rótulo wait_class do catálogo.
SELECT e.wait_class AS wait_class,
       SUM(e.time_waited_micro) / 1000 AS time_waited_ms
  FROM v$system_event e
 WHERE e.wait_class <> 'Idle'
 GROUP BY e.wait_class
