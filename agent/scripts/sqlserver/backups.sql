-- coletor: sqlserver.backups
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: SELECT em msdb.dbo.backupset (opcional: sem ela só este coletor fica desligado)
-- descricao: há quanto tempo cada banco está sem cópia de segurança (DB-013), pelo histórico que o
--            próprio SQL Server grava no msdb. Cópia completa ou diferencial em data_age_s; cópia do
--            log em log_age_s, só nos modelos de recuperação FULL e BULK_LOGGED (NULL no SIMPLE).
--            Só datas: não lê caminho, nome de arquivo nem quem fez a cópia.
--
-- Olha 35 dias para trás: o msdb guarda uma linha por cópia e pode ter milhões. Sem cópia no
-- período, a idade conta do início dele ou da criação do banco (has_data = 0).
-- Fora: bancos de sistema, somente leitura, snapshots, standby e em Always On (cada réplica só
-- registra as cópias feitas nela). Linhas de outro servidor (trazidas por uma restauração) e
-- cópias marcadas como danificadas não contam. As datas do msdb são locais, como SYSDATETIME(),
-- e gravadas em segundos inteiros: a folga de 1 s não perde a cópia feita logo após criar o banco.
WITH alvo AS (
    SELECT
        d.name,
        d.recovery_model,
        CASE WHEN d.create_date > DATEADD(DAY, -35, SYSDATETIME())
             THEN CAST(d.create_date AS datetime2(3))
             ELSE CAST(DATEADD(DAY, -35, SYSDATETIME()) AS datetime2(3)) END AS desde
    FROM sys.databases AS d
    WHERE d.database_id > 4
      AND d.state = 0
      AND d.is_read_only = 0
      AND d.is_in_standby = 0
      AND d.source_database_id IS NULL
      AND d.replica_id IS NULL
), copias AS (
    SELECT
        a.name,
        MAX(CASE WHEN b.type IN ('D', 'I') THEN b.backup_finish_date END) AS last_data,
        MAX(CASE WHEN b.type = 'L' THEN b.backup_finish_date END)         AS last_log
    FROM alvo AS a
    JOIN msdb.dbo.backupset AS b
      ON b.database_name COLLATE DATABASE_DEFAULT = a.name COLLATE DATABASE_DEFAULT
     AND b.backup_finish_date >= DATEADD(SECOND, -1, a.desde)
    WHERE b.type IN ('D', 'I', 'L')
      AND b.is_damaged = 0
      AND (b.server_name COLLATE DATABASE_DEFAULT = CAST(SERVERPROPERTY('ServerName') AS nvarchar(128)) COLLATE DATABASE_DEFAULT
           OR b.server_name COLLATE DATABASE_DEFAULT = @@SERVERNAME COLLATE DATABASE_DEFAULT)
    GROUP BY a.name
)
SELECT
    a.name                                                                   AS database_name,
    CASE WHEN c.last_data IS NULL THEN 0 ELSE 1 END                          AS has_data,
    DATEDIFF_BIG(SECOND, COALESCE(c.last_data, a.desde), SYSDATETIME())      AS data_age_s,
    CASE WHEN a.recovery_model IN (1, 2)
         THEN DATEDIFF_BIG(SECOND, COALESCE(c.last_log, a.desde), SYSDATETIME()) END AS log_age_s
FROM alvo AS a
LEFT JOIN copias AS c ON c.name = a.name
ORDER BY a.name;
