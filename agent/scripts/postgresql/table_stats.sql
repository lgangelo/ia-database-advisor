-- coletor: postgresql.table_stats
-- versao_minima: 15
-- escopo: banco
-- permissoes: pg_monitor (pg_stat_user_tables só cobre o banco da conexão, não a instância)
-- descricao: estatísticas do otimizador por tabela (pg_stat_user_tables): linhas modificadas desde a
--   última atualização das estatísticas, linhas vivas estimadas e idade da última atualização
--   (manual ou do autovacuum). Só as 20 tabelas com mais modificações: teto de séries por banco
--   (OBJECT_SERIES_PER_DATABASE, T-99). Lê só nomes de schema e tabela, nunca dados.
SELECT current_database()::text AS database,
       (t.schemaname || '.' || t.relname)::text AS table_name,
       t.n_mod_since_analyze::bigint AS modified_rows,
       t.n_live_tup::bigint AS live_rows,
       (extract(epoch FROM (now() - greatest(t.last_analyze, t.last_autoanalyze))) * 1000)::bigint AS stats_age_ms
  FROM pg_catalog.pg_stat_user_tables t
 ORDER BY t.n_mod_since_analyze DESC, t.n_live_tup DESC, t.schemaname, t.relname
 LIMIT 20;
