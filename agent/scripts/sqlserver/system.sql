-- coletor: sqlserver.system
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: memória física total e disponível do servidor onde o SQL Server roda, vista por ele.
SELECT
    m.total_physical_memory_kb       AS memory_total_kb,
    m.available_physical_memory_kb   AS memory_available_kb
FROM sys.dm_os_sys_memory AS m;
