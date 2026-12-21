-- coletor: postgresql.waits
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats: sem ele o wait_event das sessões de outros usuários vem nulo)
-- descricao: amostra das sessões de cliente ativas que estão esperando, por tipo de espera
--   (wait_event_type). Só sessões ativas: a espera de um cliente ocioso não é problema do banco.
--   O agente acumula sessões × tempo entre amostras em db_wait_duration_ms. Não lê o texto das queries.
SELECT s.wait_event_type::text AS wait_event_type,
       count(*)::bigint AS sessions
  FROM pg_catalog.pg_stat_activity s
 WHERE s.backend_type = 'client backend'
   AND s.state = 'active'
   AND s.pid <> pg_backend_pid()
   AND s.wait_event_type IS NOT NULL
 GROUP BY s.wait_event_type
 ORDER BY 1;
