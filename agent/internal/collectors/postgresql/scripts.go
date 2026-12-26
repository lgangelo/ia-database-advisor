// Package postgresql coleta métricas de instâncias PostgreSQL (E09-13) com os scripts próprios de
// agent/scripts/postgresql, somente leitura, e normaliza para o catálogo E10-01.
//
// O agente nunca instala extensão nem muda configuração: pg_stat_statements só é lido quando o
// cliente já o instalou. O texto das consultas só é lido por query_text.sql, com o envio ligado neste
// servidor (D-25).
package postgresql

import (
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
	"advisor/agent/scripts"
)

// Row é uma linha de resultado (coluna em minúsculas → valor do driver).
type Row = collect.Row

// Script é um script de coleta com o cabeçalho já lido.
type Script = collect.Script

// GrantScript é o script de criação do usuário de monitoramento de uma versão.
type GrantScript = collect.GrantScript

var (
	num  = collect.Num
	str  = collect.Str
	flag = collect.Flag
)

func sample(name string, value float64, labels map[string]string) payload.TelemetrySample {
	return collect.Sample(name, value, labels)
}

func labelValue(s string) string { return collect.LabelValue(s) }

// ValidateSample confere uma amostra contra o catálogo, como a ingestão da plataforma faz.
func ValidateSample(s payload.TelemetrySample) []string { return collect.ValidateSample(s) }

// ValidateCardinality confere o teto de séries por banco das amostras de um item.
func ValidateCardinality(s []payload.TelemetrySample) []string { return collect.ValidateCardinality(s) }

// LoadScripts lê os scripts de coleta embutidos (postgresql/*.sql), indexados pelo coletor.
func LoadScripts() (map[string]Script, error) {
	return collect.LoadScripts(scripts.FS, "postgresql", "postgresql")
}

// ParseScript lê o cabeçalho de um script de coleta PostgreSQL.
func ParseScript(file, text string) (Script, error) {
	return collect.ParseScript(file, text, "postgresql")
}

// GrantScripts devolve os scripts de grants/postgresql, em ordem de versão.
func GrantScripts() ([]GrantScript, error) {
	return collect.GrantScripts(scripts.FS, "grants/postgresql")
}

// GrantScriptFor devolve o script de usuário de monitoramento da versão principal.
func GrantScriptFor(major int) (GrantScript, error) {
	all, err := GrantScripts()
	if err != nil {
		return GrantScript{}, err
	}
	return collect.GrantScriptFor(all, major)
}
