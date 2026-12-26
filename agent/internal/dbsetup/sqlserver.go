package dbsetup

import "strings"

// SQLDefaultInstance é o nome interno da instância padrão do SQL Server.
const SQLDefaultInstance = "MSSQLSERVER"

// SQLServer é uma instância instalada nesta máquina (Windows), como está no registro.
type SQLServer struct {
	// Instance é o nome da instância; vazio na instância padrão.
	Instance string
	// Port é a porta TCP; 0 quando o registro não diz.
	Port int
	// TCP diz se o protocolo TCP/IP está ligado (vem desligado no Express e no Developer).
	TCP bool
}

// Label é o nome como aparece nas ferramentas do SQL Server.
func (s SQLServer) Label() string {
	if s.Instance == "" {
		return SQLDefaultInstance
	}
	return s.Instance
}

// PickSQLServer escolhe a instância pelo nome ou, sem nome, a única que existe.
func PickSQLServer(found []SQLServer, instance string) (SQLServer, bool) {
	if instance == "" {
		if len(found) == 1 {
			return found[0], true
		}
		return SQLServer{}, false
	}
	for _, s := range found {
		if strings.EqualFold(s.Label(), instance) {
			return s, true
		}
	}
	return SQLServer{}, false
}
