-- coletor: sqlserver.query_text
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: texto das consultas que query_stats.sql já mostrou (D-25, T-178). Só roda com o envio
--            ligado neste servidor (advisor-agent db query-text on). O agente tira os valores antes
--            de enviar. Um comando por query_hash, do plano usado por último; texto criptografado
--            fica de fora. O marcador vira a lista de identificadores, conferidos um a um.
WITH q AS (
    SELECT
        qs.query_hash,
        qs.sql_handle,
        qs.statement_start_offset,
        qs.statement_end_offset,
        ROW_NUMBER() OVER (PARTITION BY qs.query_hash ORDER BY qs.last_execution_time DESC, qs.plan_handle) AS rn
    FROM sys.dm_exec_query_stats AS qs
    WHERE qs.query_hash IN (@query_ids@)
)
SELECT
    CONVERT(varchar(18), q.query_hash, 1) AS query_id,
    SUBSTRING(
        st.text,
        q.statement_start_offset / 2 + 1,
        CASE
            WHEN q.statement_end_offset = -1 THEN 32001
            WHEN (q.statement_end_offset - q.statement_start_offset) / 2 + 1 > 32001 THEN 32001
            ELSE (q.statement_end_offset - q.statement_start_offset) / 2 + 1
        END
    ) AS sql_text
FROM q
CROSS APPLY sys.dm_exec_sql_text(q.sql_handle) AS st
WHERE q.rn = 1
  AND st.encrypted = 0
  AND st.text IS NOT NULL;
