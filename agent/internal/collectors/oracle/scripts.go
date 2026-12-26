// Package oracle coleta métricas de instâncias Oracle (E09-12) com os scripts próprios de
// agent/scripts/oracle, somente leitura, e normaliza para o catálogo E10-01.
//
// Sem packs pagos (D-02): nada dos Diagnostics/Tuning Packs (lista negada em
// agent/scripts/licensing/denylist.txt, conferida pela guarda de licenciamento). O histórico de sessões é
// amostragem própria de V$SESSION. O texto das consultas (SQL_FULLTEXT) só é lido por query_text.sql,
// com o envio ligado neste servidor (D-25).
// Instância única: RAC é recusado até a política P-12.
package oracle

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
	need = collect.Need
)

func sample(name string, value float64, labels map[string]string) payload.TelemetrySample {
	return collect.Sample(name, value, labels)
}

func labelValue(s string) string { return collect.LabelValue(s) }

func dbLabel(name string) map[string]string { return map[string]string{"database": labelValue(name)} }

// ValidateSample confere uma amostra contra o catálogo, como a ingestão da plataforma faz.
func ValidateSample(s payload.TelemetrySample) []string { return collect.ValidateSample(s) }

// ValidateCardinality confere o teto de séries por banco das amostras de um item.
func ValidateCardinality(s []payload.TelemetrySample) []string { return collect.ValidateCardinality(s) }

// LoadScripts lê os scripts de coleta embutidos (oracle/*.sql), indexados pelo coletor.
func LoadScripts() (map[string]Script, error) {
	return collect.LoadScripts(scripts.FS, "oracle", "oracle")
}

// GrantScripts devolve os scripts de grants/oracle, em ordem de versão (19, 21, 23 = 26ai).
func GrantScripts() ([]GrantScript, error) {
	return collect.GrantScripts(scripts.FS, "grants/oracle")
}

// GrantScriptFor devolve o script de usuário de monitoramento da versão principal interna
// (19, 21 ou 23; a 26ai é 23.26).
func GrantScriptFor(major int) (GrantScript, error) {
	all, err := GrantScripts()
	if err != nil {
		return GrantScript{}, err
	}
	return collect.GrantScriptFor(all, major)
}
