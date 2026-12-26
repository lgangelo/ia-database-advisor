-- coletor: oracle.permissions
-- versao_minima: 19
-- escopo: instancia
-- permissoes: nenhuma além de CREATE SESSION (ALL_OBJECTS, SESSION_PRIVS e SESSION_ROLES são públicas)
-- descricao: quais views do dicionário o usuário de monitoramento consegue ler. Lê só nomes de views e
--   privilégios da própria sessão.
SELECT o.object_name AS object_name
  FROM all_objects o
 WHERE o.owner = 'SYS'
   AND o.object_type = 'VIEW'
   AND o.object_name IN ('V_$INSTANCE', 'V_$DATABASE', 'V_$PARAMETER', 'V_$CONTAINERS', 'V_$SESSION',
                         'V_$LOCK', 'V_$SYSTEM_EVENT', 'V_$SYSSTAT', 'V_$CON_SYSSTAT', 'V_$OSSTAT',
                         'V_$SQLSTATS', 'V_$DATAFILE', 'V_$TEMPFILE', 'CDB_TABLESPACE_USAGE_METRICS',
                         'CDB_TABLESPACES', 'V_$RMAN_BACKUP_JOB_DETAILS', 'V_$BACKUP_SET_DETAILS',
                         'V_$ARCHIVE_DEST', 'V_$ARCHIVE_DEST_STATUS', 'V_$ARCHIVED_LOG', 'V_$DATAGUARD_STATS',
                         'V_$DATAFILE_HEADER', 'CDB_SCHEDULER_JOBS', 'CDB_SCHEDULER_JOB_RUN_DETAILS')
UNION ALL
SELECT p.privilege
  FROM session_privs p
 WHERE p.privilege = 'SELECT ANY DICTIONARY'
UNION ALL
SELECT r.role
  FROM session_roles r
 WHERE r.role IN ('SELECT_CATALOG_ROLE', 'DBA')
