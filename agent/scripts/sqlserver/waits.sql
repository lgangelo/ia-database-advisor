-- coletor: sqlserver.waits
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: tempo de espera acumulado por tipo de wait desde o início da instância (ou desde
--            o último DBCC SQLPERF('sys.dm_os_wait_stats', CLEAR), que o agente nunca executa).
--
-- O agrupamento em classes (wait_class) e a exclusão das esperas ociosas ficam no agente
-- (internal/collectors/sqlserver/waitclass.go), para serem testados sem banco.
SELECT
    w.wait_type,
    w.waiting_tasks_count,
    w.wait_time_ms,
    w.signal_wait_time_ms
FROM sys.dm_os_wait_stats AS w
WHERE w.wait_time_ms > 0;
