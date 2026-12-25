-- coletor: sqlserver.blocking
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: quem causa o bloqueio (T-123): uma linha por espera (quem espera, quem segura) com os
--            dados de quem segura. Só roda quando locks.sql achou sessão bloqueada. O agente
--            acha a origem da cadeia e envia só ela.
--
-- blocking_session_id = -2: transação distribuída órfã, que não tem sessão (dados nulos).
-- Não lê o texto das consultas, o nome da máquina nem o endereço do cliente.
SELECT DISTINCT
    r.session_id          AS waiter,
    r.blocking_session_id AS blocker,
    s.login_name,
    s.program_name,
    t.transaction_open_ms,
    CASE WHEN s.session_id IS NULL THEN NULL
         WHEN EXISTS (SELECT 1 FROM sys.dm_exec_requests AS q WHERE q.session_id = s.session_id) THEN 0
         WHEN s.open_transaction_count > 0 THEN 1
         ELSE 0 END       AS idle_in_transaction
FROM sys.dm_exec_requests AS r
LEFT JOIN sys.dm_exec_sessions AS s ON s.session_id = r.blocking_session_id
OUTER APPLY (
    SELECT DATEDIFF_BIG(ms, MIN(a.transaction_begin_time), GETDATE()) AS transaction_open_ms
    FROM sys.dm_tran_session_transactions AS st
    JOIN sys.dm_tran_active_transactions AS a ON a.transaction_id = st.transaction_id
    WHERE st.session_id = r.blocking_session_id
) AS t
WHERE (r.blocking_session_id > 0 OR r.blocking_session_id = -2)
  AND r.blocking_session_id <> r.session_id
  AND r.session_id <> @@SPID;
