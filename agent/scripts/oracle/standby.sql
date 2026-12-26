-- coletor: oracle.standby
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$ARCHIVE_DEST, V_$ARCHIVE_DEST_STATUS, V_$ARCHIVED_LOG e V_$DATABASE
-- descricao: bancos de reserva que ESTE banco principal alimenta (destinos de log do tipo STANDBY), um por linha:
--   até quando os dados foram aplicados (lag_s), há quanto tempo chegou o último arquivo de log (sync_age_s) e o
--   ritmo de chegada nos últimos 7 dias (interval_s; nulo com aplicação em tempo real). O ponto aplicado vem de
--   APPLIED_SCN convertido em hora, só com o SCN dentro dos logs dos últimos 3 dias (SCN antigo dá erro na
--   conversão), ou do último log marcado como aplicado; vale o mais recente dos dois.
--   delay_s é o atraso combinado na configuração (DELAY), se houver. Sem linha = o banco não
--   alimenta nenhum standby conhecido: cópia de logs por script próprio (sem Data Guard) não aparece aqui.
--   Não lê caminho, serviço nem mensagem de erro do destino.
WITH dest AS (
  SELECT a.dest_id AS dest_id,
         a.db_unique_name AS db_unique_name,
         a.status AS status,
         a.applied_scn AS applied_scn,
         a.delay_mins AS delay_mins,
         s.recovery_mode AS recovery_mode
    FROM v$archive_dest a
    JOIN v$archive_dest_status s
      ON s.dest_id = a.dest_id
   WHERE a.target = 'STANDBY'
     AND a.status NOT IN ('INACTIVE', 'ALTERNATE')
     AND NVL(s.type, 'UNKNOWN') <> 'FAR SYNC'
),
sent AS (
  SELECT l.dest_id AS dest_id,
         l.applied AS applied,
         l.next_time AS next_time,
         l.completion_time AS completion_time,
         (l.completion_time - LAG(l.completion_time) OVER (PARTITION BY l.dest_id ORDER BY l.completion_time)) * 86400 AS gap_s
    FROM v$archived_log l
   WHERE l.standby_dest = 'YES'
     AND l.completion_time > SYSDATE - 35
),
arrivals AS (
  SELECT dest_id,
         MAX(CASE WHEN applied IN ('YES', 'IN-MEMORY') THEN next_time END) AS applied_until,
         MAX(completion_time) AS last_arrival,
         COUNT(CASE WHEN completion_time > SYSDATE - 7 THEN gap_s END) AS gap_count,
         PERCENTILE_DISC(0.9) WITHIN GROUP (ORDER BY CASE WHEN completion_time > SYSDATE - 7 THEN gap_s END) AS interval_s
    FROM sent
   GROUP BY dest_id
),
recent AS (
  SELECT MIN(l.first_change#) AS min_scn
    FROM v$archived_log l
   WHERE l.standby_dest = 'NO'
     AND l.first_time > SYSDATE - 3
),
points AS (
  SELECT d.dest_id AS dest_id,
         d.db_unique_name AS db_unique_name,
         d.status AS status,
         d.recovery_mode AS recovery_mode,
         d.delay_mins AS delay_mins,
         a.applied_until AS log_until,
         CASE WHEN d.applied_scn >= r.min_scn AND d.applied_scn <= b.current_scn
              THEN CAST(SCN_TO_TIMESTAMP(d.applied_scn) AS DATE) END AS scn_until,
         a.last_arrival AS last_arrival,
         a.gap_count AS gap_count,
         a.interval_s AS interval_s
    FROM dest d
   CROSS JOIN recent r
   CROSS JOIN v$database b
    LEFT JOIN arrivals a
      ON a.dest_id = d.dest_id
)
SELECT CASE WHEN db_unique_name IS NULL OR db_unique_name = 'NONE' THEN 'destino ' || dest_id ELSE db_unique_name END AS standby,
       CASE WHEN status = 'VALID' THEN 1 ELSE 0 END AS dest_ok,
       ROUND((SYSDATE - GREATEST(NVL(scn_until, log_until), NVL(log_until, scn_until))) * 86400) AS lag_s,
       ROUND((SYSDATE - last_arrival) * 86400) AS sync_age_s,
       CASE WHEN gap_count >= 3 AND NVL(recovery_mode, 'UNKNOWN') NOT LIKE '%REAL TIME APPLY%' THEN ROUND(interval_s) END AS interval_s,
       CASE WHEN delay_mins > 0 THEN delay_mins * 60 END AS delay_s
  FROM points
 ORDER BY standby, lag_s
