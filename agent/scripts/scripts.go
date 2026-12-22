// Package scripts embute no binário os scripts SQL do agente: os de coleta
// (sqlserver/*.sql, executados pelos coletores) e os de criação do usuário de monitoramento
// (grants/sqlserver/*.sql, exibidos ao cliente e usados nos testes de integração).
//
// Os arquivos continuam legíveis no repositório para revisão do cliente e passam pela guarda de
// licenciamento (internal/licensing) e pelo teste de somente leitura dos coletores.
package scripts

import "embed"

// FS contém os scripts embutidos, com os caminhos relativos a agent/scripts.
//
//go:embed sqlserver/*.sql grants/sqlserver/*.sql postgresql/*.sql grants/postgresql/*.sql oracle/*.sql grants/oracle/*.sql
var FS embed.FS
