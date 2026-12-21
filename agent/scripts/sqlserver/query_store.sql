-- coletor: sqlserver.query_store
-- versao_minima: 14.0
-- escopo: banco
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+), com acesso
--             ao banco (CONNECT ANY DATABASE)
-- descricao: execuções concluídas e tempo total por intervalo do Query Store nas últimas 2 h.
--            Roda no contexto de cada banco com o Query Store JÁ ligado pelo cliente; o agente
--            nunca habilita nem altera o Query Store.
--
-- O agente guarda os totais da coleta anterior por intervalo e calcula a média só das
-- execuções novas (delta), para que db_query_duration_ms seja a média no intervalo da coleta.
-- execution_type = 0: execuções regulares concluídas (sem as abortadas e as com exceção).
-- avg_duration está em microssegundos.
SELECT
    rs.runtime_stats_interval_id                      AS interval_id,
    SUM(rs.count_executions)                          AS executions,
    SUM(rs.avg_duration * rs.count_executions)        AS total_duration_us
FROM sys.query_store_runtime_stats AS rs
JOIN sys.query_store_runtime_stats_interval AS i
    ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE rs.execution_type = 0
  AND i.end_time >= DATEADD(HOUR, -2, SYSDATETIMEOFFSET())
GROUP BY rs.runtime_stats_interval_id;
