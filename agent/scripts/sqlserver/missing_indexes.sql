-- coletor: sqlserver.missing_indexes
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: índices ausentes sugeridos pelo otimizador (DB-008), somados por tabela: buscas e
--            varreduras que teriam usado as sugestões desde o início da instância e o maior ganho
--            estimado (avg_user_impact). Só o nome da tabela, que vem pronto na coluna statement
--            da DMV (sem precisar de VIEW ANY DEFINITION); as colunas sugeridas não são lidas.
--            Só as 20 tabelas de maior ganho por banco: teto de séries (OBJECT_SERIES_PER_DATABASE, T-99).
WITH s AS (
    SELECT
        d.database_id,
        d.statement,
        SUM(gs.user_seeks + gs.user_scans) AS uses,
        MAX(gs.avg_user_impact) AS max_impact,
        SUM((gs.user_seeks + gs.user_scans) * gs.avg_total_user_cost * gs.avg_user_impact) AS score
    FROM sys.dm_db_missing_index_details AS d
    JOIN sys.dm_db_missing_index_groups AS g ON g.index_handle = d.index_handle
    JOIN sys.dm_db_missing_index_group_stats AS gs ON gs.group_handle = g.index_group_handle
    GROUP BY d.database_id, d.statement
), r AS (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY s.database_id ORDER BY s.score DESC, s.statement) AS rn
    FROM s
)
SELECT
    db.name           AS database_name,
    r.statement       AS table_statement,
    r.uses,
    r.max_impact
FROM r
JOIN sys.databases AS db ON db.database_id = r.database_id AND db.state = 0
WHERE r.rn <= 20
ORDER BY db.name, r.rn;
