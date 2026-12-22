-- coletor: oracle.sessions
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SESSION, V_$CONTAINERS e V_$DATABASE
-- descricao: amostragem própria de sessões (no lugar do ASH, D-02): sessões de usuário por contêiner e quantas
--   estão trabalhando (ACTIVE e não paradas num evento ocioso), sem a sessão do agente. Lê só
--   estado e classe de espera, nunca SQL, usuário ou máquina.
SELECT NVL(c.name, d.name) AS database,
       COUNT(*) AS connections,
       SUM(CASE
             WHEN s.status = 'ACTIVE'
              AND NOT (s.state = 'WAITING' AND s.wait_class = 'Idle')
              AND s.sid <> TO_NUMBER(SYS_CONTEXT('USERENV', 'SID'))
             THEN 1 ELSE 0
           END) AS active
  FROM v$session s
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = s.con_id
 WHERE s.type = 'USER'
   AND s.con_id <> 2
 GROUP BY NVL(c.name, d.name)
