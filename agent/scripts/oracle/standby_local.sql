-- coletor: oracle.standby_local
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$DATAGUARD_STATS, V_$DATAFILE_HEADER, V_$DATAFILE e V_$DATABASE
-- descricao: defasagem vista do próprio banco de reserva, quando o agente se conecta nele (aberto para leitura).
--   Com Data Guard, a linha "apply lag" de V$DATAGUARD_STATS (texto +DD HH:MM:SS, com a hora do cálculo e a do
--   último dado recebido). Sem ela, num standby físico, o ponto de recuperação mais antigo dos arquivos de dados
--   abertos para gravação (fora os somente leitura e a PDB$SEED). Faz parte do coletor oracle.standby. Banco em
--   MOUNT não aceita usuário comum: aí nada disto roda. Não lê nome de arquivo.
SELECT d.db_unique_name AS standby,
       (SELECT MAX(s.value) FROM v$dataguard_stats s WHERE s.name = 'apply lag') AS apply_lag,
       (SELECT MAX(s.time_computed) FROM v$dataguard_stats s WHERE s.name = 'apply lag') AS computed_at,
       (SELECT MAX(s.datum_time) FROM v$dataguard_stats s WHERE s.name = 'apply lag') AS datum_at,
       CASE WHEN d.database_role = 'PHYSICAL STANDBY'
            THEN (SELECT ROUND((SYSDATE - MIN(h.checkpoint_time)) * 86400)
                    FROM v$datafile_header h
                    JOIN v$datafile f
                      ON f.file# = h.file#
                   WHERE f.enabled = 'READ WRITE'
                     AND f.status IN ('ONLINE', 'SYSTEM')
                     AND h.con_id <> 2) END AS checkpoint_age_s
  FROM v$database d
