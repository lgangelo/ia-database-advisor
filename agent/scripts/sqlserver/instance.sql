-- coletor: sqlserver.instance
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: nenhuma além do login (SERVERPROPERTY e fn_my_permissions são públicos)
-- descricao: versão, edição e login em uso. Também serve de teste de disponibilidade (db_up).
--
-- Somente leitura. Precisa funcionar mesmo sem as permissões de monitoramento: é com ele que o
-- agente descobre o que falta.
SELECT
    CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
    CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(128))   AS product_level,
    CAST(SERVERPROPERTY('ProductUpdateLevel') AS nvarchar(128)) AS product_update_level,
    CAST(SERVERPROPERTY('Edition') AS nvarchar(128))        AS edition,
    CAST(SERVERPROPERTY('EngineEdition') AS int)            AS engine_edition,
    CAST(ISNULL(SERVERPROPERTY('IsHadrEnabled'), 0) AS int) AS hadr_enabled,
    SUSER_SNAME()                                           AS login_name,
    CAST(IS_SRVROLEMEMBER(N'sysadmin') AS int)              AS is_sysadmin;
