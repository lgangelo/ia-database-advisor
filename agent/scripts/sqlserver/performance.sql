-- coletor: sqlserver.performance
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: movimento e uso da memória pelos contadores do próprio SQL Server: transações por
--            banco, lotes de comandos, acerto do cache de dados e vida útil da página.
--
-- Contador "/sec" é acumulado desde o início da instância (a plataforma calcula a taxa). O acerto
-- de cache só tem sentido dividido pelo contador "base" do mesmo objeto. "Page life expectancy" vem
-- em segundos e só do Buffer Manager (o Buffer Node repete a medida por nó NUMA).
-- O tempdb fica fora das transações: é movimento interno do servidor.
WITH counters AS (
    SELECT
        RTRIM(pc.object_name)   AS object_name,   -- nchar(128) com espaços à direita
        RTRIM(pc.counter_name)  AS counter_name,
        RTRIM(pc.instance_name) AS instance_name,
        pc.cntr_value
    FROM sys.dm_os_performance_counters AS pc
)
SELECT
    CASE c.counter_name
        WHEN N'Batch Requests/sec'          THEN 'batch_requests'
        WHEN N'Buffer cache hit ratio'      THEN 'cache_hits'
        WHEN N'Buffer cache hit ratio base' THEN 'cache_base'
        ELSE 'page_life_seconds'
    END                              AS counter,
    CAST(NULL AS nvarchar(128))      AS database_name,
    CAST(c.cntr_value AS bigint)     AS value
FROM counters AS c
WHERE (c.object_name LIKE N'%:SQL Statistics' AND c.counter_name = N'Batch Requests/sec')
   OR (c.object_name LIKE N'%:Buffer Manager'
       AND c.counter_name IN (N'Buffer cache hit ratio', N'Buffer cache hit ratio base', N'Page life expectancy'))
UNION ALL
SELECT
    'transactions',
    CAST(d.name AS nvarchar(128)) COLLATE DATABASE_DEFAULT,
    CAST(c.cntr_value AS bigint)
FROM counters AS c
JOIN sys.databases AS d
    ON d.name COLLATE DATABASE_DEFAULT = c.instance_name COLLATE DATABASE_DEFAULT
WHERE c.object_name LIKE N'%:Databases'
  AND c.counter_name = N'Transactions/sec'
  AND d.state = 0
  AND d.database_id <> 2;
