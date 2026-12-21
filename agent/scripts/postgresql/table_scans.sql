-- coletor: postgresql.table_scans
-- versao_minima: 15
-- escopo: banco
-- permissoes: pg_monitor (pg_stat_user_tables e pg_stat_user_indexes só cobrem o banco da conexão)
-- descricao: uso de índices por tabela (DB-008): varreduras sequenciais e linhas lidas por elas,
--   buscas por índice e quantos índices comuns (nem únicos nem chave primária) nunca foram usados
--   desde o último reset das estatísticas. Só as 20 tabelas com mais linhas lidas em varredura
--   sequencial: teto de séries por banco (OBJECT_SERIES_PER_DATABASE, T-99). Lê só nomes de
--   schema e tabela, nunca dados.
SELECT current_database()::text AS database,
       (t.schemaname || '.' || t.relname)::text AS table_name,
       COALESCE(t.seq_scan, 0)::bigint AS seq_scans,
       COALESCE(t.seq_tup_read, 0)::bigint AS seq_rows_read,
       COALESCE(t.idx_scan, 0)::bigint AS index_scans,
       (SELECT count(*)
          FROM pg_catalog.pg_stat_user_indexes i
          JOIN pg_catalog.pg_index x ON x.indexrelid = i.indexrelid
         WHERE i.relid = t.relid
           AND i.idx_scan = 0
           AND NOT x.indisunique
           AND NOT x.indisprimary)::bigint AS unused_indexes
  FROM pg_catalog.pg_stat_user_tables t
 ORDER BY t.seq_tup_read DESC NULLS LAST, t.schemaname, t.relname
 LIMIT 20;
