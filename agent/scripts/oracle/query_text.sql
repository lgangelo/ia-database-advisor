-- coletor: oracle.query_text
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$SQLSTATS (a mesma de query_stats.sql; sem pacote pago)
-- descricao: texto das consultas que query_stats.sql já mostrou (D-25, T-178). Só roda com o envio
--   ligado neste servidor (advisor-agent db query-text on). O agente tira os valores antes de
--   enviar. O marcador vira a lista de SQL_ID, conferidos um a um.
SELECT s.sql_id AS query_id,
       SUBSTR(s.sql_fulltext, 1, 32001) AS sql_text
  FROM v$sqlstats s
 WHERE s.sql_id IN (@query_ids@)
   AND s.con_id <> 2
