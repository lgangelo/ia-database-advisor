-- coletor: sqlserver.system
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: memória física total e disponível do servidor onde o SQL Server roda, vista por ele, e
--            o tempo de CPU que o processo do SQL Server já usou, somando todos os processadores.
--
-- A CPU vem das colunas documentadas de sys.dm_os_sys_info. O histórico pronto de
-- sys.dm_os_ring_buffers não é usado: a Microsoft declara a coluna record como não suportada.
SELECT
    m.total_physical_memory_kb                          AS memory_total_kb,
    m.available_physical_memory_kb                      AS memory_available_kb,
    i.process_kernel_time_ms + i.process_user_time_ms   AS process_cpu_ms,
    i.ms_ticks                                          AS uptime_ms,
    i.sqlserver_start_time_ms_ticks                     AS started_ms,
    i.cpu_count                                         AS cpu_count
FROM sys.dm_os_sys_memory AS m
CROSS JOIN sys.dm_os_sys_info AS i;
