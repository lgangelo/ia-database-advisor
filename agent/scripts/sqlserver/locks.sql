-- coletor: sqlserver.locks
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: locks e bloqueios por banco: sessões bloqueadas (request esperando lock de outra
--            sessão), a maior espera atual e os pedidos de lock em espera. Uma linha por banco.
--
-- blocking_session_id > 0: bloqueada por outra sessão; -2: bloqueada por transação distribuída
-- órfã (também segura locks). -3/-4/-5 são esperas de recuperação/latch, não de lock.
SELECT
    d.name                            AS database_name,
    ISNULL(b.blocked_sessions, 0)     AS blocked_sessions,
    ISNULL(b.max_wait_ms, 0)          AS max_wait_ms,
    ISNULL(l.waiting_lock_requests, 0) AS waiting_lock_requests
FROM sys.databases AS d
LEFT JOIN (
    SELECT r.database_id,
           COUNT(DISTINCT r.session_id) AS blocked_sessions,
           MAX(r.wait_time)             AS max_wait_ms
    FROM sys.dm_exec_requests AS r
    WHERE (r.blocking_session_id > 0 OR r.blocking_session_id = -2)
      AND r.session_id <> @@SPID
    GROUP BY r.database_id
) AS b ON b.database_id = d.database_id
LEFT JOIN (
    SELECT tl.resource_database_id, COUNT(*) AS waiting_lock_requests
    FROM sys.dm_tran_locks AS tl
    WHERE tl.request_status = N'WAIT'
    GROUP BY tl.resource_database_id
) AS l ON l.resource_database_id = d.database_id
WHERE d.state = 0;
