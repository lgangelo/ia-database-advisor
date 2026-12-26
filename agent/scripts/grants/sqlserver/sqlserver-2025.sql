-- Usuário de monitoramento do AI Database Advisor — SQL Server 2025 (17.x)
-- versao: 17
--
-- Cria (se não existir) um login SQL só para o agente, com o mínimo para ler as visões de
-- desempenho. Ele NÃO lê dados de tabelas de negócio, não altera nada e não é sysadmin.
--
-- Rode como sysadmin (ou com ALTER ANY LOGIN + permissão de conceder as permissões abaixo):
--   sqlcmd -S <servidor> -E -b -i sqlserver-2025.sql \
--          -v ADVISOR_LOGIN="advisor_monitor" ADVISOR_PASSWORD="<senha forte>"
-- A senha só passa pelo sqlcmd; depois ela é digitada no "advisor-agent db add", que a guarda
-- localmente (DPAPI no Windows, arquivo 0600 no Linux). Nunca vai para a plataforma.
-- A senha não pode conter aspas simples (vai dentro de um literal N'...').
--
-- Permissões e por quê:
--   VIEW SERVER PERFORMANCE STATE  ler as DMVs de sessões, requests, waits, locks, arquivos,
--                              contadores de desempenho e a sessão system_health. Mais
--                              restrita que VIEW SERVER STATE (não inclui o estado de segurança).
--   CONNECT ANY DATABASE       entrar em cada banco (inclusive os criados depois) para ler o
--                              Query Store, sem criar usuário banco a banco. Não dá acesso a
--                              dados: sem SELECT em tabela nenhuma.
--   VIEW ANY DATABASE          listar os bancos (padrão do public; concedida explicitamente
--                              para instâncias endurecidas).
--   SELECT em msdb.dbo.backupset   ler as datas dos backups, para avisar quando um banco está
--                              sem cópia recente. É a única tabela liberada. Opcional: sem o
--                              trecho do msdb no fim, só a verificação de backup fica desligada.
--
-- Login do Windows em vez de login SQL: troque o CREATE LOGIN por
--   CREATE LOGIN [DOMINIO\conta] FROM WINDOWS;  (e use esse nome nos GRANTs)
-- Para remover: USE msdb; DROP USER [advisor_monitor]; e depois DROP LOGIN [advisor_monitor];
SET NOCOUNT ON;

IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'$(ADVISOR_LOGIN)')
    CREATE LOGIN [$(ADVISOR_LOGIN)] WITH PASSWORD = N'$(ADVISOR_PASSWORD)',
        DEFAULT_DATABASE = [master], CHECK_POLICY = ON, CHECK_EXPIRATION = OFF;

GRANT VIEW SERVER PERFORMANCE STATE TO [$(ADVISOR_LOGIN)];
GRANT CONNECT ANY DATABASE TO [$(ADVISOR_LOGIN)];
GRANT VIEW ANY DATABASE TO [$(ADVISOR_LOGIN)];

GO
USE msdb;
GO
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE sid = SUSER_SID(N'$(ADVISOR_LOGIN)'))
    CREATE USER [$(ADVISOR_LOGIN)] FOR LOGIN [$(ADVISOR_LOGIN)];
GRANT SELECT ON dbo.backupset TO [$(ADVISOR_LOGIN)];
GO
USE master;
GO

PRINT N'Login $(ADVISOR_LOGIN) pronto para o AI Database Advisor.';
