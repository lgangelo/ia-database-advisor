// Package collect reúne o que os coletores de banco (SQL Server, PostgreSQL) têm em comum:
// o catálogo de métricas E10-01, a leitura dos valores devolvidos pelos drivers, o cabeçalho
// dos scripts de coleta e o estado de cada coletor para o heartbeat.
package collect

import (
	"math"
	"slices"
	"strings"
	"unicode/utf16"

	"advisor/agent/internal/payload"
)

// MetricDef espelha uma entrada de METRIC_CATALOG (packages/contracts/src/metrics/catalog.ts).
// TestCatalogMatchesContracts confere este mapa contra o arquivo TypeScript.
type MetricDef struct {
	Type   string
	Unit   string
	Labels []string
}

// CatalogVersion acompanha METRIC_CATALOG_VERSION.
const CatalogVersion = 1

// Catalog é o catálogo indexado pelo nome da métrica. Só leitura.
var Catalog = map[string]MetricDef{}

// catalogEntries: nome, tipo, unidade e rótulos permitidos (posicional, na ordem do catálogo).
var catalogEntries = []struct {
	name, typ, unit string
	labels          []string
}{
	{"db_up", "gauge", "bool", nil},
	{"db_collector_up", "gauge", "bool", nil},
	{"db_connections_total", "gauge", "connections", nil},
	{"db_connections_max", "gauge", "connections", nil},
	{"db_connections_usable_max", "gauge", "connections", nil},
	{"db_active_sessions", "gauge", "sessions", []string{"database"}},
	{"db_blocked_sessions", "gauge", "sessions", []string{"database"}},
	{"db_deadlocks_total", "counter", "count", nil},
	{"db_transactions_total", "counter", "count", []string{"database"}},
	{"db_database_size_bytes", "gauge", "bytes", []string{"database"}},
	{"db_cache_hit_ratio", "gauge", "ratio", nil},
	{"db_query_duration_ms", "gauge", "ms", []string{"database"}},
	{"db_wait_duration_ms", "counter", "ms", []string{"wait_class"}},
	{"db_cpu_usage_ratio", "gauge", "ratio", nil},
	{"db_io_read_bytes_total", "counter", "bytes", []string{"database"}},
	{"db_io_write_bytes_total", "counter", "bytes", []string{"database"}},
}

func init() {
	for _, e := range catalogEntries {
		Catalog[e.name] = MetricDef{Type: e.typ, Unit: e.unit, Labels: e.labels}
	}
}

// MaxLabelValueLength acompanha MAX_LABEL_VALUE_LENGTH (contado em unidades UTF-16, como no JS).
const MaxLabelValueLength = 128

// Sample monta uma amostra com tipo e unidade do catálogo. Nome fora do catálogo é erro de
// programação (os testes de cada coletor cobrem todos os nomes usados).
func Sample(name string, value float64, labels map[string]string) payload.TelemetrySample {
	def, ok := Catalog[name]
	if !ok {
		panic("métrica fora do catálogo: " + name)
	}
	if labels == nil {
		labels = map[string]string{}
	}
	return payload.TelemetrySample{Name: name, Type: def.Type, Value: value, Unit: def.Unit, Labels: labels}
}

// LabelValue deixa um valor de rótulo dentro das regras do catálogo: sem caracteres de
// controle e com no máximo 128 unidades UTF-16. Vazio vira "(sem nome)".
func LabelValue(s string) string {
	s = strings.Map(func(r rune) rune {
		if isControl(r) {
			return '?'
		}
		return r
	}, s)
	if s == "" {
		return "(sem nome)"
	}
	return TruncateUTF16(s, MaxLabelValueLength)
}

// TruncateUTF16 corta s em no máximo n unidades UTF-16 (a contagem do zod), sem partir runa.
func TruncateUTF16(s string, n int) string {
	units := 0
	for i, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if units+w > n {
			return s[:i]
		}
		units += w
	}
	return s
}

// ValidateSample confere uma amostra contra o catálogo, como validateMetricSample da
// plataforma faz na ingestão. Lista vazia = válida.
func ValidateSample(s payload.TelemetrySample) []string {
	def, ok := Catalog[s.Name]
	if !ok {
		return []string{"métrica fora do catálogo: " + s.Name}
	}
	var out []string
	if s.Type != def.Type {
		out = append(out, s.Name+": tipo "+s.Type+", esperado "+def.Type)
	}
	if s.Unit != def.Unit {
		out = append(out, s.Name+": unidade "+s.Unit+", esperada "+def.Unit)
	}
	switch {
	case math.IsNaN(s.Value) || math.IsInf(s.Value, 0):
		out = append(out, s.Name+": valor não finito")
	case s.Value < 0:
		out = append(out, s.Name+": valor negativo")
	case def.Unit == "bool" && s.Value != 0 && s.Value != 1:
		out = append(out, s.Name+": bool precisa ser 0 ou 1")
	case def.Unit == "ratio" && s.Value > 1:
		out = append(out, s.Name+": proporção acima de 1")
	}
	if s.Labels == nil {
		out = append(out, s.Name+": labels não pode ser nulo")
	}
	for k, v := range s.Labels {
		if !slices.Contains(def.Labels, k) {
			out = append(out, s.Name+": rótulo não permitido "+k)
		}
		if v == "" || len(utf16.Encode([]rune(v))) > MaxLabelValueLength || strings.ContainsFunc(v, isControl) {
			out = append(out, s.Name+": valor inválido no rótulo "+k)
		}
	}
	return out
}

func isControl(r rune) bool { return r < 0x20 || r == 0x7f }
