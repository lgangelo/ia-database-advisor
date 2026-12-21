// Package sqlserver é o coletor SQL Server do agente (E09-10, E09-14, D-04).
//
// Executa os scripts próprios de agent/scripts/sqlserver (embutidos no binário pelo pacote
// advisor/agent/scripts) com um login somente leitura e normaliza o resultado para o catálogo de
// métricas da plataforma (packages/contracts/src/metrics, E10-01). Também detecta as
// capacidades da instância: versão, edição, Query Store por banco e permissões do login, com o
// GRANT exato do que faltar.
//
// Regras:
//   - nenhum script escreve nada nem depende de recurso da edição Enterprise (teste de somente
//     leitura em scripts_test.go e guarda de licenciamento em internal/licensing);
//   - o Query Store só é lido quando o cliente já o habilitou; o agente nunca o liga;
//   - nada de texto de SQL, session id ou dado de negócio nas métricas: só contagens, tempos e
//     tamanhos, com os rótulos permitidos pelo catálogo (database, wait_class);
//   - a senha nunca aparece em log nem em mensagem de erro (scrub em conn.go).
//
// A execução passa pela interface Querier: em produção é o go-mssqldb (conn.go); nos testes,
// resultados gravados em testdata/.
package sqlserver
