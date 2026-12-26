-- coletor: sqlserver.volumes
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: tamanho e espaço livre de cada volume onde há arquivo de banco; no máximo os 20 com
--            menor parte livre.
--
-- Os arquivos vêm de sys.dm_io_virtual_file_stats: sys.master_files exige VIEW ANY DEFINITION e,
-- sem ela, volta vazia sem erro. No Linux o SQL Server não informa o ponto de montagem (NULL).
WITH volumes AS (
    SELECT
        v.volume_mount_point     AS mount_point,
        v.total_bytes,
        MIN(v.available_bytes)   AS available_bytes
    FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS f
    CROSS APPLY sys.dm_os_volume_stats(f.database_id, f.file_id) AS v
    GROUP BY v.volume_mount_point, v.total_bytes
)
SELECT TOP (20)
    mount_point,
    CAST(total_bytes AS bigint)      AS total_bytes,
    CAST(available_bytes AS bigint)  AS available_bytes
FROM volumes
WHERE total_bytes > 0
ORDER BY CAST(available_bytes AS float) / total_bytes, mount_point, total_bytes;
