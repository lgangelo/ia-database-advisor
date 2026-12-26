-- coletor: postgresql.query_text
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats); extensão pg_stat_statements já instalada pelo cliente
-- descricao: texto das consultas que query_stats.sql já mostrou (D-25, T-178). Só roda com o envio
--   ligado neste servidor (advisor-agent db query-text on). O agente tira os valores antes de
--   enviar. Texto escondido por falta de permissão fica de fora. Os marcadores viram o schema da
--   extensão e a lista de identificadores, conferidos um a um.
SELECT DISTINCT ON (d.datname, s.queryid)
       d.datname::text AS database,
       s.queryid::text AS query_id,
       left(s.query, 32001) AS sql_text
  FROM @pgss_schema@.pg_stat_statements(true) s
  JOIN pg_catalog.pg_database d ON d.oid = s.dbid
 WHERE s.toplevel
   AND s.queryid = ANY ('{@query_ids@}'::bigint[])
   AND s.query IS NOT NULL
   AND s.query <> '<insufficient privilege>'
 ORDER BY d.datname, s.queryid, s.calls DESC;
