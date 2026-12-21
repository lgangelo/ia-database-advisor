package sqlserver

import (
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/scripts"
)

// Escopo de um script de coleta (instancia: uma vez, no master; banco: em cada banco elegível).
const (
	ScopeInstance = collect.ScopeInstance
	ScopeDatabase = collect.ScopeDatabase
)

// Script é um script de coleta com o cabeçalho já lido (formato em collect.Script).
type Script = collect.Script

// GrantScript é o script de criação do usuário de monitoramento de uma versão.
type GrantScript = collect.GrantScript

// LoadScripts lê os scripts de coleta embutidos (sqlserver/*.sql), indexados pelo coletor.
func LoadScripts() (map[string]Script, error) {
	return collect.LoadScripts(scripts.FS, "sqlserver", "sqlserver")
}

// ParseScript lê o cabeçalho de um script de coleta SQL Server.
func ParseScript(file, text string) (Script, error) {
	return collect.ParseScript(file, text, "sqlserver")
}

// GrantScripts devolve os scripts de grants/sqlserver, em ordem de versão.
func GrantScripts() ([]GrantScript, error) {
	return collect.GrantScripts(scripts.FS, "grants/sqlserver")
}

// GrantScriptFor devolve o script de GRANT para uma versão principal (o da própria versão; para
// versão mais nova que todas, o mais novo).
func GrantScriptFor(major int) (GrantScript, error) {
	all, err := GrantScripts()
	if err != nil {
		return GrantScript{}, err
	}
	return collect.GrantScriptFor(all, major)
}
