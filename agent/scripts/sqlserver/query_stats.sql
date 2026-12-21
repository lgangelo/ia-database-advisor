-- coletor: sqlserver.query_stats
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: acumulados por consulta para a regressão SQL (DB-007), do cache de planos
--            (sys.dm_exec_query_stats, sem exigir Query Store): execuções, duração, CPU e leituras
--            lógicas somadas por query_hash. O texto e o plano da consulta nunca são lidos. O banco
--            vem do atributo dbid de um dos planos. Só as 100 de maior duração acumulada por banco;
--            o agente envia as 20 de maior duração no intervalo (T-101).
WITH a AS (
    SELECT TOP (500)
        qs.query_hash,
        MAX(qs.plan_handle)                              AS plan_handle,
        SUM(qs.execution_count)                          AS calls,
        SUM(CAST(qs.total_elapsed_time AS float)) / 1000 AS total_elapsed_ms,
        SUM(CAST(qs.total_worker_time AS float)) / 1000  AS total_cpu_ms,
        SUM(CAST(qs.total_logical_reads AS float))       AS logical_reads
    FROM sys.dm_exec_query_stats AS qs
    WHERE qs.query_hash <> 0x0000000000000000
    GROUP BY qs.query_hash
    ORDER BY total_elapsed_ms DESC
), d AS (
    SELECT a.*, CONVERT(int, pa.value) AS database_id
    FROM a
    CROSS APPLY sys.dm_exec_plan_attributes(a.plan_handle) AS pa
    WHERE pa.attribute = N'dbid'
), r AS (
    SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d.database_id ORDER BY d.total_elapsed_ms DESC, d.query_hash) AS rn
    FROM d
)
SELECT
    db.name                                AS database_name,
    CONVERT(varchar(18), r.query_hash, 1)  AS query_id,
    r.calls,
    r.total_elapsed_ms,
    r.total_cpu_ms,
    r.logical_reads
FROM r
JOIN sys.databases AS db ON db.database_id = r.database_id
WHERE r.rn <= 100
ORDER BY db.name, r.rn;
