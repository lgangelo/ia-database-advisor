-- coletor: sqlserver.deadlocks
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: deadlocks. Contador acumulado da instância (Number of Deadlocks/sec, _Total, que
--            apesar do nome é cumulativo) e os relatórios xml_deadlock_report que a sessão
--            system_health (padrão de toda instância, todas as edições) guarda no ring_buffer:
--            quantidade e horário (UTC) do mais recente.
--
-- O agente só lê a sessão system_health; não cria nem altera sessões de Extended Events.
WITH health AS (
    SELECT CAST(t.target_data AS xml) AS target_data
    FROM sys.dm_xe_sessions AS s
    JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address
    WHERE s.name = N'system_health'
      AND t.target_name = N'ring_buffer'
),
reports AS (
    SELECT e.n.value('(@timestamp)[1]', 'datetime2(3)') AS event_time
    FROM health AS h
    CROSS APPLY h.target_data.nodes('/RingBufferTarget/event[@name="xml_deadlock_report"]') AS e(n)
)
SELECT
    CAST(pc.cntr_value AS bigint)                                          AS deadlocks_total,
    (SELECT COUNT(*) FROM sys.dm_xe_sessions WHERE name = N'system_health') AS system_health_running,
    (SELECT COUNT(*) FROM reports)                                         AS deadlock_reports,
    (SELECT MAX(event_time) FROM reports)                                  AS last_deadlock_utc
FROM sys.dm_os_performance_counters AS pc
WHERE RTRIM(pc.object_name) LIKE N'%:Locks'   -- nchar(128) com espaços à direita
  AND pc.counter_name = N'Number of Deadlocks/sec'
  AND pc.instance_name = N'_Total';
