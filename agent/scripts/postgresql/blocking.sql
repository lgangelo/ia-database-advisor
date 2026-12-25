-- coletor: postgresql.blocking
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor
-- descricao: quem causa o bloqueio (T-123): sessões que seguram outras e não esperam ninguém, com
--   quantas esperam por elas, direta ou indiretamente. Só roda quando locks.sql achou sessão
--   bloqueada. pid 0 em pg_blocking_pids = transação preparada (PREPARE TRANSACTION), sem sessão:
--   session_id sai nulo. Não lê o texto das queries, a máquina nem o endereço do cliente.
WITH RECURSIVE waits AS MATERIALIZED (
  SELECT DISTINCT a.pid AS waiter, b.pid AS blocker
    FROM pg_catalog.pg_stat_activity a
   CROSS JOIN LATERAL unnest(CASE WHEN a.wait_event_type = 'Lock'
                                  THEN pg_blocking_pids(a.pid) END) AS b(pid)
   WHERE a.wait_event_type = 'Lock'
), chain AS (
  SELECT w.blocker AS root, w.waiter
    FROM waits w
   WHERE NOT EXISTS (SELECT 1 FROM waits x WHERE x.waiter = w.blocker)
  UNION
  SELECT c.root, w.waiter
    FROM chain c
    JOIN waits w ON w.blocker = c.waiter
), roots AS (
  SELECT c.root, count(*) AS blocked_count
    FROM chain c
   GROUP BY c.root
)
SELECT nullif(r.root, 0)::text AS session_id,
       s.usename::text AS user_name,
       s.application_name::text AS program,
       floor(extract(epoch FROM clock_timestamp() - s.xact_start) * 1000)::bigint AS transaction_open_ms,
       s.state IN ('idle in transaction', 'idle in transaction (aborted)') AS idle_in_transaction,
       r.blocked_count::bigint AS blocked_count
  FROM roots r
  LEFT JOIN pg_catalog.pg_stat_activity s ON s.pid = r.root
 ORDER BY r.blocked_count DESC, s.xact_start
 LIMIT 10;
