-- coletor: oracle.rman
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$RMAN_BACKUP_JOB_DETAILS, V_$BACKUP_SET_DETAILS, V_$ARCHIVE_DEST, V_$DATABASE e V_$PARAMETER
-- descricao: histórico de backup do RMAN nos últimos 35 dias, uma linha por tipo: full (completo ou nível 0),
--   incremental (nível 1 ou maior), log (arquivos de log, sozinhos ou junto dos dados) e data (full ou
--   incremental, o que vale para "há quanto tempo há cópia"). Cópia parcial (datafile, control file, spfile,
--   recovery area) não conta. Certo = COMPLETED ou COMPLETED WITH WARNINGS; FAILED e COMPLETED WITH ERRORS são
--   falha; em andamento fica de fora. interval_s é o ritmo observado: em 9 de cada 10 vezes a cópia seguinte
--   veio antes disso. Idades pelo relógio do servidor. Não lê comando, saída, caminho nem nome de arquivo.
WITH conf AS (
  SELECT d.name AS database,
         d.log_mode AS log_mode,
         ROUND((SYSDATE - d.created) * 86400) AS db_age_s,
         (SELECT MAX(p.value) FROM v$parameter p WHERE p.name = 'control_file_record_keep_time') AS keep_days,
         (SELECT COUNT(*) FROM v$archive_dest a WHERE a.target = 'STANDBY' AND a.status <> 'INACTIVE') AS standby_dests
    FROM v$database d
),
sets AS (
  SELECT b.session_recid AS session_recid,
         b.session_stamp AS session_stamp,
         MAX(CASE WHEN b.incremental_level >= 1 THEN 1 ELSE 0 END) AS has_incremental,
         MAX(CASE WHEN b.backup_type = 'L' THEN 1 ELSE 0 END) AS has_log
    FROM v$backup_set_details b
   WHERE b.completion_time > SYSDATE - 35
   GROUP BY b.session_recid, b.session_stamp
),
jobs AS (
  SELECT j.input_type AS input_type,
         j.end_time AS end_time,
         j.elapsed_seconds AS elapsed_s,
         CASE WHEN j.status IN ('COMPLETED', 'COMPLETED WITH WARNINGS') THEN 1 ELSE 0 END AS ok,
         NVL(s.has_incremental, 0) AS has_incremental,
         NVL(s.has_log, 0) AS has_log
    FROM v$rman_backup_job_details j
    LEFT JOIN sets s
      ON s.session_recid = j.session_recid
     AND s.session_stamp = j.session_stamp
   WHERE j.start_time > SYSDATE - 35
     AND j.end_time IS NOT NULL
     AND j.status NOT LIKE 'RUNNING%'
),
kinds AS (
  SELECT 'data' AS kind, end_time, elapsed_s, ok
    FROM jobs
   WHERE input_type IN ('DB FULL', 'DB INCR')
  UNION ALL
  SELECT 'full', end_time, elapsed_s, ok
    FROM jobs
   WHERE input_type = 'DB FULL'
      OR (input_type = 'DB INCR' AND has_incremental = 0)
  UNION ALL
  SELECT 'incremental', end_time, elapsed_s, ok
    FROM jobs
   WHERE input_type = 'DB INCR'
     AND has_incremental = 1
  UNION ALL
  SELECT 'log', end_time, elapsed_s, ok
    FROM jobs
   WHERE input_type = 'ARCHIVELOG'
      OR has_log = 1
),
runs AS (
  SELECT kind,
         MAX(CASE WHEN ok = 1 THEN end_time END) AS last_ok_end,
         MAX(ok) KEEP (DENSE_RANK LAST ORDER BY end_time) AS last_run_ok,
         MAX(elapsed_s) KEEP (DENSE_RANK LAST ORDER BY CASE WHEN ok = 1 THEN end_time END NULLS FIRST) AS duration_s,
         SUM(CASE WHEN ok = 0 AND end_time > SYSDATE - 1 THEN 1 ELSE 0 END) AS failed_24h
    FROM kinds
   GROUP BY kind
),
gaps AS (
  SELECT kind,
         COUNT(gap_s) AS gap_count,
         PERCENTILE_DISC(0.9) WITHIN GROUP (ORDER BY gap_s) AS interval_s
    FROM (SELECT kind,
                 (end_time - LAG(end_time) OVER (PARTITION BY kind ORDER BY end_time)) * 86400 AS gap_s
            FROM kinds
           WHERE ok = 1)
   GROUP BY kind
)
SELECT c.database AS database,
       c.log_mode AS log_mode,
       c.db_age_s AS db_age_s,
       c.keep_days AS keep_days,
       c.standby_dests AS standby_dests,
       k.kind AS kind,
       ROUND((SYSDATE - r.last_ok_end) * 86400) AS age_s,
       r.last_run_ok AS last_run_ok,
       ROUND(r.duration_s) AS duration_s,
       NVL(r.failed_24h, 0) AS failed_24h,
       ROUND(g.interval_s) AS interval_s,
       NVL(g.gap_count, 0) AS gap_count
  FROM conf c
 CROSS JOIN (SELECT 'data' AS kind FROM dual
             UNION ALL SELECT 'full' FROM dual
             UNION ALL SELECT 'incremental' FROM dual
             UNION ALL SELECT 'log' FROM dual) k
  LEFT JOIN runs r
    ON r.kind = k.kind
  LEFT JOIN gaps g
    ON g.kind = k.kind
 ORDER BY k.kind
