-- coletor: sqlserver.databases
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW ANY DATABASE (concedida ao public por padrão)
-- descricao: todos os bancos visíveis e o estado de cada um (SUSPECT, RECOVERY_PENDING…, DB-016);
--            nos que estão ONLINE, se o login tem acesso e se o Query Store está ligado.
--
-- state: 0 ONLINE, 1 RESTORING, 2 RECOVERING, 3 RECOVERY_PENDING, 4 SUSPECT, 5 EMERGENCY, 6 OFFLINE.
-- Segundo a Microsoft, a linha de um banco OFFLINE só aparece para quem tem ALTER ANY DATABASE ou
-- CREATE DATABASE, que o agente não pede: banco colocado OFFLINE tende a sumir desta lista.
-- O agente só LÊ o estado do Query Store; nunca o habilita nem altera (decisão do cliente).
SELECT
    d.database_id,
    d.name                                   AS database_name,
    CAST(d.state AS int)                     AS state,
    CAST(d.is_read_only AS int)              AS is_read_only,
    CAST(CASE WHEN d.state = 0 THEN ISNULL(HAS_DBACCESS(d.name), 0) ELSE 0 END AS int) AS has_access,
    CAST(d.is_query_store_on AS int)         AS query_store_on
FROM sys.databases AS d
ORDER BY d.database_id;
