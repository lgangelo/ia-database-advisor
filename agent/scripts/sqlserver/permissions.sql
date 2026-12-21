-- coletor: sqlserver.permissions
-- versao_minima: 14.0
-- escopo: instancia
-- permissoes: nenhuma além do login (fn_my_permissions é público)
-- descricao: permissões efetivas do login no nível do servidor, para mostrar o GRANT que falta.
SELECT p.permission_name
FROM sys.fn_my_permissions(NULL, N'SERVER') AS p;
