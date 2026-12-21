-- coletor: sqlserver.sessions
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: conexões abertas, limite efetivo de conexões e sessões com request em execução
--            por banco (sessões e requests). Uma linha por banco online.
--
-- A sessão do próprio agente (@@SPID) não conta. "user connections" = 0 significa sem limite
-- configurado: vale o máximo da instância (@@MAX_CONNECTIONS) em connections_max, e
-- connections_usable_max sai 0, que a regra DB-004 trata como "não se aplica".
SELECT
    d.name                              AS database_name,
    ISNULL(a.active_sessions, 0)        AS active_sessions,
    c.connections_total,
    m.connections_max,
    m.connections_usable_max
FROM sys.databases AS d
LEFT JOIN (
    SELECT r.database_id, COUNT(DISTINCT r.session_id) AS active_sessions
    FROM sys.dm_exec_requests AS r
    JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id
    WHERE s.is_user_process = 1
      AND r.session_id <> @@SPID
    GROUP BY r.database_id
) AS a ON a.database_id = d.database_id
CROSS JOIN (
    SELECT COUNT(*) AS connections_total
    FROM sys.dm_exec_connections
) AS c
CROSS JOIN (
    SELECT CASE WHEN CAST(cfg.value_in_use AS int) = 0 THEN @@MAX_CONNECTIONS
                ELSE CAST(cfg.value_in_use AS int) END AS connections_max,
           CAST(cfg.value_in_use AS int) AS connections_usable_max
    FROM sys.configurations AS cfg
    WHERE cfg.name = N'user connections'
) AS m
WHERE d.state = 0;
