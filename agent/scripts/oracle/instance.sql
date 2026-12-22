-- coletor: oracle.instance
-- versao_minima: 19
-- escopo: instancia
-- permissoes: SELECT em V_$INSTANCE, V_$DATABASE, V_$PARAMETER e V_$CONTAINERS
-- descricao: versão, edição, papel e modo de abertura do banco, contêiner da conexão (CDB/PDB), RAC
--   (cluster_database e V$INSTANCE.PARALLEL), limites de sessões e processos e quantas PDBs o usuário
--   enxerga (sem CONTAINER_DATA, a conexão no CDB$ROOT só vê o root).
SELECT i.version_full AS version_full,
       i.edition AS edition,
       i.parallel AS parallel,
       d.name AS db_name,
       d.cdb AS cdb,
       d.database_role AS database_role,
       d.open_mode AS open_mode,
       SYS_CONTEXT('USERENV', 'CON_NAME') AS con_name,
       SYS_CONTEXT('USERENV', 'SESSION_USER') AS login,
       (SELECT p.value FROM v$parameter p WHERE p.name = 'cluster_database') AS cluster_database,
       (SELECT p.value FROM v$parameter p WHERE p.name = 'sessions') AS sessions_max,
       (SELECT p.value FROM v$parameter p WHERE p.name = 'processes') AS processes_max,
       (SELECT COUNT(*) FROM v$containers c WHERE c.con_id > 2) AS pdbs_visible
  FROM v$instance i
 CROSS JOIN v$database d
