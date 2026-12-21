-- coletor: sqlserver.database_size
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: tamanho e crescimento: tamanho em disco de cada banco (dados + log, todos os
--            arquivos) e bytes lidos/escritos desde o início da instância. O crescimento é a
--            variação do tamanho entre coletas (calculada na plataforma).
--
-- sys.dm_io_virtual_file_stats evita ler sys.master_files (que exigiria VIEW ANY DEFINITION).
SELECT
    d.name                       AS database_name,
    SUM(v.size_on_disk_bytes)    AS size_bytes,
    SUM(v.num_of_bytes_read)     AS read_bytes,
    SUM(v.num_of_bytes_written)  AS written_bytes,
    COUNT(*)                     AS file_count
FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS v
JOIN sys.databases AS d ON d.database_id = v.database_id
WHERE d.state = 0
GROUP BY d.name;
