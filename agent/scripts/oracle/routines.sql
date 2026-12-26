-- coletor: oracle.routines
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em CDB_SCHEDULER_JOBS, CDB_SCHEDULER_JOB_RUN_DETAILS, V_$CONTAINERS e V_$DATABASE
-- descricao: rotinas agendadas por contêiner: situação, última execução, duração, próxima, falhas em 24 h e atraso.
--   Do Scheduler e do DBMS_JOB: desde a 19c o DBMS_JOB cria uma rotina do Scheduler (nome DBMS_JOB$_número). Ficam
--   fora as do SYS e as dos usuários internos do Oracle. Só as 20 primeiras por contêiner, com as de problema na
--   frente (teto de séries, T-99); routine_count é o total. Execução interrompida (STOPPED) não conta como falha.
--   Não lê o comando, os argumentos, o comentário, a mensagem de erro nem o dono da rotina (o dono só serve para
--   filtrar e casar as linhas).
WITH runs AS (
  SELECT r.con_id AS con_id,
         r.owner AS owner,
         r.job_name AS job_name,
         MAX(CASE WHEN r.status = 'SUCCEEDED' THEN 1 ELSE 0 END) KEEP (DENSE_RANK LAST ORDER BY r.log_date, r.log_id) AS last_ok,
         SUM(CASE WHEN r.status = 'FAILED' AND r.log_date > SYSTIMESTAMP - INTERVAL '1' DAY THEN 1 ELSE 0 END) AS failures_24h
    FROM cdb_scheduler_job_run_details r
   WHERE r.log_date > SYSTIMESTAMP - INTERVAL '35' DAY
     AND r.status IN ('SUCCEEDED', 'FAILED')
   GROUP BY r.con_id, r.owner, r.job_name
),
jobs AS (
  SELECT j.con_id AS con_id,
         j.owner AS owner,
         j.job_name AS job_name,
         CASE WHEN j.state IN ('BROKEN', 'FAILED', 'CHAIN_STALLED') THEN 3
              WHEN j.state = 'RUNNING' THEN 2
              WHEN j.state IN ('COMPLETED', 'SUCCEEDED') THEN 4
              WHEN j.enabled = 'FALSE' OR j.state IN ('DISABLED', 'STOPPED') THEN 0
              ELSE 1 END AS state_code,
         j.state AS state,
         CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE) AS now_utc,
         CAST(SYS_EXTRACT_UTC(j.last_start_date) AS DATE) AS last_utc,
         CAST(SYS_EXTRACT_UTC(j.next_run_date) AS DATE) AS next_utc,
         EXTRACT(DAY FROM j.last_run_duration) * 86400 + EXTRACT(HOUR FROM j.last_run_duration) * 3600
           + EXTRACT(MINUTE FROM j.last_run_duration) * 60 + EXTRACT(SECOND FROM j.last_run_duration) AS duration_s
    FROM cdb_scheduler_jobs j
   WHERE j.con_id <> 2
     AND j.owner NOT IN ('SYS', 'ANONYMOUS', 'APPQOSSYS', 'AUDSYS', 'CTXSYS', 'DBSFWUSER', 'DBSNMP', 'DGPDB_INT',
                         'DIP', 'DVF', 'DVSYS', 'EXFSYS', 'FLOWS_FILES', 'GGSHAREDCAP', 'GGSYS',
                         'GSMADMIN_INTERNAL', 'GSMCATUSER', 'GSMUSER', 'LBACSYS', 'MDDATA', 'MDSYS', 'MGMT_VIEW',
                         'OJVMSYS', 'OLAPSYS', 'ORACLE_OCM', 'ORDDATA', 'ORDPLUGINS', 'ORDSYS', 'OUTLN',
                         'REMOTE_SCHEDULER_AGENT', 'SI_INFORMTN_SCHEMA', 'SYS$UMF', 'SYSBACKUP', 'SYSDG', 'SYSKM',
                         'SYSMAN', 'SYSRAC', 'WMSYS', 'XDB', 'XS$NULL')
     AND NOT REGEXP_LIKE(j.owner, '^APEX_[0-9]+$')
),
facts AS (
  SELECT j.con_id AS con_id,
         j.owner AS owner,
         j.job_name AS job_name,
         j.state_code AS state_code,
         (j.now_utc - j.last_utc) * 86400 AS last_age_s,
         j.duration_s AS duration_s,
         CASE WHEN j.state_code = 1 AND j.next_utc > j.now_utc THEN (j.next_utc - j.now_utc) * 86400 END AS next_in_s,
         CASE WHEN j.state = 'SCHEDULED' AND j.state_code = 1 AND j.next_utc IS NOT NULL
              THEN GREATEST((j.now_utc - j.next_utc) * 86400, 0) END AS delay_s,
         CASE WHEN j.next_utc > j.last_utc THEN (j.next_utc - j.last_utc) * 86400 END AS interval_s,
         r.last_ok AS last_ok,
         NVL(r.failures_24h, 0) AS failures_24h
    FROM jobs j
    LEFT JOIN runs r
      ON r.con_id = j.con_id
     AND r.owner = j.owner
     AND r.job_name = j.job_name
),
ranked AS (
  SELECT f.con_id, f.job_name, f.state_code, f.last_age_s, f.duration_s, f.next_in_s, f.delay_s, f.interval_s,
         f.last_ok, f.failures_24h,
         COUNT(*) OVER (PARTITION BY f.con_id) AS routine_count,
         ROW_NUMBER() OVER (PARTITION BY f.con_id, f.job_name ORDER BY f.owner) AS same_name,
         ROW_NUMBER() OVER (PARTITION BY f.con_id
                                ORDER BY CASE WHEN f.state_code = 3 THEN 0
                                              WHEN f.state_code = 0 THEN 4
                                              WHEN f.last_ok = 0 THEN 1
                                              WHEN f.delay_s > 900 THEN 2
                                              ELSE 3 END, f.job_name, f.owner) AS rn
    FROM facts f
)
SELECT NVL(c.name, d.name) AS database,
       x.job_name AS routine,
       x.same_name AS same_name,
       x.routine_count AS routine_count,
       x.state_code AS state_code,
       ROUND(x.last_age_s) AS last_age_s,
       ROUND(x.duration_s) AS duration_s,
       ROUND(x.next_in_s) AS next_in_s,
       ROUND(x.delay_s) AS delay_s,
       ROUND(x.interval_s) AS interval_s,
       x.last_ok AS last_ok,
       x.failures_24h AS failures_24h
  FROM ranked x
 CROSS JOIN v$database d
  LEFT JOIN v$containers c
    ON c.con_id = x.con_id
 WHERE x.rn <= 20
 ORDER BY database, x.rn
