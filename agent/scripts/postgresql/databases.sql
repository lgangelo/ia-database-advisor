-- coletor: postgresql.databases
-- versao_minima: 15
-- escopo: instancia
-- permissoes: nenhuma (catálogo pg_database é público)
-- descricao: bancos que aceitam conexão (sem templates) e se o login tem CONNECT
SELECT d.datname::text AS database,
       has_database_privilege(d.oid, 'CONNECT') AS has_access
  FROM pg_catalog.pg_database d
 WHERE d.datallowconn
   AND NOT d.datistemplate
 ORDER BY d.datname;
