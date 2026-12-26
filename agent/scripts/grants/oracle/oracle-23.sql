-- Usuário de monitoramento do AI Database Advisor — Oracle 26ai (versão interna 23.26).
-- versao: 23
--
-- Rodar uma vez com SQL*Plus ou SQLcl, conectado como SYS AS SYSDBA no CDB$ROOT (ou na instância,
-- se o banco não for CDB):
--
--   sqlplus / as sysdba @oracle-23.sql C##ADVISOR_MONITOR
--   sqlplus "sys@//<servidor>:1521/<serviço do CDB> as sysdba" @oracle-23.sql C##ADVISOR_MONITOR
--
-- A senha do usuário novo é pedida sem eco (ACCEPT … HIDE): nunca vai na linha de comando.
-- Em automação, mande a senha como primeira linha da entrada padrão.
--
-- O agente só lê: CREATE SESSION e SELECT nas views do dicionário listadas abaixo. Nada de DBA,
-- SELECT ANY DICTIONARY, SELECT_CATALOG_ROLE ou acesso às tabelas da aplicação. Nenhuma view dos
-- Diagnostics/Tuning Packs (AWR, ASH, DBA_HIST_*, SQL Monitor): D-02.
--
-- CDB: o usuário é comum (o nome começa com C##), recebe os privilégios em todos os contêineres
-- (CONTAINER=ALL) e CONTAINER_DATA=ALL, para que a conexão no CDB$ROOT enxergue as PDBs nas
-- views V$. Sem isso só o root é coletado.
-- Não-CDB: usuário comum do banco (qualquer nome, ex.: ADVISOR_MONITOR).
-- V$SQLSTATS tem as colunas SQL_TEXT e SQL_FULLTEXT; o agente não as lê (o privilégio do Oracle
-- vale para a view inteira). O mesmo vale para o caminho e o erro em V$ARCHIVE_DEST, o nome do arquivo em
-- V$ARCHIVED_LOG e V$DATAFILE_HEADER e o comando e a mensagem de erro nas views CDB_SCHEDULER_*: o agente
-- não lê essas colunas (os scripts de coleta são conferidos por teste).
-- Backup, banco de reserva e rotinas (da V_$RMAN_BACKUP_JOB_DETAILS em diante) são opcionais: sem elas o
-- agente coleta o resto e a tela diz o que falta.
--
-- Pode rodar de novo: cria o usuário se não existir e, se existir, troca a senha, desbloqueia e
-- reaplica os privilégios. Trava: não mexe num usuário existente que tenha o papel DBA.
-- A senha não pode ter aspas duplas nem ~ seguido de aspas simples.
-- Oracle 26ai: sempre CDB. A versão interna é 23.26; a 23ai (23.4 a 23.9) saiu do suporte (D-17).

SET VERIFY OFF
SET FEEDBACK OFF
SET DEFINE ON
SET SERVEROUTPUT ON
WHENEVER SQLERROR EXIT SQL.SQLCODE

DEFINE ADVISOR_LOGIN = '&1'
ACCEPT ADVISOR_PASSWORD CHAR PROMPT 'Senha do usuário de monitoramento (sem eco): ' HIDE

DECLARE
  v_login    VARCHAR2(128)  := UPPER(q'~&&ADVISOR_LOGIN~');
  v_password VARCHAR2(1024) := q'~&&ADVISOR_PASSWORD~';
  v_cdb      VARCHAR2(3);
  v_scope    VARCHAR2(20)   := '';
  v_exists   NUMBER;
  v_dba      NUMBER;
  v_views    SYS.ODCIVARCHAR2LIST := SYS.ODCIVARCHAR2LIST(
    'V_$INSTANCE', 'V_$DATABASE', 'V_$PARAMETER', 'V_$CONTAINERS', 'V_$SESSION', 'V_$LOCK',
    'V_$SYSTEM_EVENT', 'V_$SYSSTAT', 'V_$CON_SYSSTAT', 'V_$OSSTAT', 'V_$SQLSTATS', 'V_$DATAFILE',
    'V_$TEMPFILE', 'CDB_TABLESPACE_USAGE_METRICS', 'CDB_TABLESPACES', 'V_$RMAN_BACKUP_JOB_DETAILS',
    'V_$BACKUP_SET_DETAILS', 'V_$ARCHIVE_DEST', 'V_$ARCHIVE_DEST_STATUS', 'V_$ARCHIVED_LOG', 'V_$DATAGUARD_STATS',
    'V_$DATAFILE_HEADER', 'CDB_SCHEDULER_JOBS', 'CDB_SCHEDULER_JOB_RUN_DETAILS');
  PROCEDURE run(p_sql VARCHAR2) IS
  BEGIN
    EXECUTE IMMEDIATE p_sql;
  END;
BEGIN
  IF NOT REGEXP_LIKE(v_login, '^[A-Z][A-Z0-9_$#]{0,127}$') THEN
    RAISE_APPLICATION_ERROR(-20001, 'nome de usuário inválido: use letras, números, _, $ ou #');
  END IF;
  IF v_password IS NULL OR INSTR(v_password, '"') > 0 THEN
    RAISE_APPLICATION_ERROR(-20002, 'senha vazia ou com aspas duplas');
  END IF;
  SELECT cdb INTO v_cdb FROM v$database;
  IF v_cdb = 'YES' THEN
    IF SYS_CONTEXT('USERENV', 'CON_NAME') <> 'CDB$ROOT' THEN
      RAISE_APPLICATION_ERROR(-20003, 'conecte no CDB$ROOT como SYSDBA: o usuário é comum e enxerga todas as PDBs');
    END IF;
    IF v_login NOT LIKE 'C##%' THEN
      RAISE_APPLICATION_ERROR(-20004, 'em CDB o usuário precisa ser comum: comece o nome com C## (ex.: C##ADVISOR_MONITOR)');
    END IF;
    v_scope := ' CONTAINER=ALL';
  END IF;
  SELECT COUNT(*) INTO v_dba FROM dba_role_privs WHERE grantee = v_login AND granted_role = 'DBA';
  IF v_dba > 0 THEN
    RAISE_APPLICATION_ERROR(-20005, 'o usuário ' || v_login || ' já existe e tem o papel DBA; escolha outro nome');
  END IF;
  SELECT COUNT(*) INTO v_exists FROM dba_users WHERE username = v_login;
  IF v_exists = 0 THEN
    run('CREATE USER ' || v_login || ' IDENTIFIED BY "' || v_password || '"' || v_scope);
  ELSE
    run('ALTER USER ' || v_login || ' IDENTIFIED BY "' || v_password || '" ACCOUNT UNLOCK' || v_scope);
  END IF;
  run('GRANT CREATE SESSION TO ' || v_login || v_scope);
  FOR i IN 1 .. v_views.COUNT LOOP
    run('GRANT SELECT ON SYS.' || v_views(i) || ' TO ' || v_login || v_scope);
  END LOOP;
  IF v_cdb = 'YES' THEN
    run('ALTER USER ' || v_login || ' SET CONTAINER_DATA = ALL CONTAINER = CURRENT');
  END IF;
  DBMS_OUTPUT.PUT_LINE('OK: usuário de monitoramento ' || v_login || ' pronto (CREATE SESSION e SELECT em '
    || v_views.COUNT || ' views do dicionário).');
END;
/

UNDEFINE ADVISOR_PASSWORD
UNDEFINE ADVISOR_LOGIN
UNDEFINE 1
