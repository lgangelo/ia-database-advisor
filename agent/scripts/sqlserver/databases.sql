-- coletor: sqlserver.databases
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW ANY DATABASE (concedida ao public por padrão)
-- descricao: bancos online, se o login tem acesso a cada um e se o Query Store está ligado.
--
-- O agente só LÊ o estado do Query Store; nunca o habilita nem altera (decisão do cliente).
SELECT
    d.database_id,
    d.name                                   AS database_name,
    CAST(d.is_read_only AS int)              AS is_read_only,
    CAST(ISNULL(HAS_DBACCESS(d.name), 0) AS int) AS has_access,
    CAST(d.is_query_store_on AS int)         AS query_store_on
FROM sys.databases AS d
WHERE d.state = 0                            -- ONLINE
ORDER BY d.database_id;
