-- coletor: sqlserver.transaction_log
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: log de transações de cada banco online: tamanho atual, parte usada e o motivo de o
--            espaço não ser reaproveitado (sys.databases.log_reuse_wait).
--
-- O uso é sobre o tamanho atual do arquivo: um log que ainda pode crescer não está no fim com 100%.
-- Snapshot de banco não tem log próprio e fica fora.
WITH log_counters AS (
    SELECT
        RTRIM(pc.instance_name) AS instance_name,   -- nchar(128) com espaços à direita
        RTRIM(pc.counter_name)  AS counter_name,
        pc.cntr_value
    FROM sys.dm_os_performance_counters AS pc
    WHERE RTRIM(pc.object_name) LIKE N'%:Databases'
      AND pc.counter_name IN (N'Log File(s) Size (KB)', N'Log File(s) Used Size (KB)')
)
SELECT
    d.name                         AS database_name,
    CAST(d.log_reuse_wait AS int)  AS log_reuse_wait,
    MAX(CASE WHEN c.counter_name = N'Log File(s) Size (KB)' THEN c.cntr_value END)      AS log_size_kb,
    MAX(CASE WHEN c.counter_name = N'Log File(s) Used Size (KB)' THEN c.cntr_value END) AS log_used_kb
FROM sys.databases AS d
LEFT JOIN log_counters AS c
    ON c.instance_name COLLATE DATABASE_DEFAULT = d.name COLLATE DATABASE_DEFAULT
WHERE d.state = 0
  AND d.source_database_id IS NULL
GROUP BY d.name, d.log_reuse_wait;
