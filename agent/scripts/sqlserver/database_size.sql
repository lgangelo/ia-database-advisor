-- coletor: sqlserver.database_size
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: VIEW SERVER STATE (2017/2019) | VIEW SERVER PERFORMANCE STATE (2022+)
-- descricao: tamanho e crescimento: tamanho em disco de cada banco (dados + log, todos os
--            arquivos) e, desde o início da instância, bytes, operações e tempo de espera de
--            leitura e escrita. O crescimento é a variação do tamanho entre coletas, e a latência é
--            espera ÷ operações entre duas coletas (as duas calculadas na plataforma).
--
-- sys.dm_io_virtual_file_stats evita ler sys.master_files (que exigiria VIEW ANY DEFINITION).
SELECT
    d.name                       AS database_name,
    SUM(v.size_on_disk_bytes)    AS size_bytes,
    SUM(v.num_of_bytes_read)     AS read_bytes,
    SUM(v.num_of_bytes_written)  AS written_bytes,
    SUM(v.num_of_reads)          AS read_ops,
    SUM(v.num_of_writes)         AS write_ops,
    SUM(v.io_stall_read_ms)      AS read_stall_ms,
    SUM(v.io_stall_write_ms)     AS write_stall_ms,
    COUNT(*)                     AS file_count
FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS v
JOIN sys.databases AS d ON d.database_id = v.database_id
WHERE d.state = 0
GROUP BY d.name;
