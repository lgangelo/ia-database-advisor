-- coletor: postgresql.database_size
-- versao_minima: 15
-- escopo: instancia
-- permissoes: pg_monitor (pg_read_all_stats) ou CONNECT em cada banco
-- descricao: tamanho de cada banco (pg_database_size). Banco sem acesso vem nulo e é ignorado.
--   Roda no ciclo lento: pg_database_size percorre os arquivos do banco.
SELECT d.datname::text AS database,
       CASE WHEN has_database_privilege(d.oid, 'CONNECT')
              OR pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')
            THEN pg_database_size(d.oid)::float8 END AS size_bytes
  FROM pg_catalog.pg_database d
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY d.datname;
