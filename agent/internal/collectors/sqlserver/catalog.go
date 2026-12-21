package sqlserver

import (
	"math"
	"slices"
	"strings"
	"unicode/utf16"

	"advisor/agent/internal/payload"
)

// metricDef espelha uma entrada de METRIC_CATALOG (packages/contracts/src/metrics/catalog.ts).
// TestCatalogMatchesContracts confere este mapa contra o arquivo TypeScript.
type metricDef struct {
	Type   string
	Unit   string
	Labels []string
}

// catalogVersion acompanha METRIC_CATALOG_VERSION.
const catalogVersion = 1

var catalog = map[string]metricDef{}

// catalogEntries: nome, tipo, unidade e rótulos permitidos (posicional, na ordem do catálogo).
var catalogEntries = []struct {
	name, typ, unit string
	labels          []string
}{
	{"db_up", "gauge", "bool", nil},
	{"db_collector_up", "gauge", "bool", nil},
	{"db_connections_total", "gauge", "connections", nil},
	{"db_connections_max", "gauge", "connections", nil},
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
		catalog[e.name] = metricDef{Type: e.typ, Unit: e.unit, Labels: e.labels}
	}
}

// maxLabelValueLength acompanha MAX_LABEL_VALUE_LENGTH (contado em unidades UTF-16, como no JS).
const maxLabelValueLength = 128

// sample monta uma amostra com tipo e unidade do catálogo. Nome fora do catálogo é erro de
// programação (os testes cobrem todos os nomes usados).
func sample(name string, value float64, labels map[string]string) payload.TelemetrySample {
	def, ok := catalog[name]
	if !ok {
		panic("métrica fora do catálogo: " + name)
	}
	if labels == nil {
		labels = map[string]string{}
	}
	return payload.TelemetrySample{Name: name, Type: def.Type, Value: value, Unit: def.Unit, Labels: labels}
}

// labelValue deixa um valor de rótulo dentro das regras do catálogo: sem caracteres de
// controle e com no máximo 128 unidades UTF-16. Vazio vira "(sem nome)".
func labelValue(s string) string {
	s = strings.Map(func(r rune) rune {
		if isControl(r) {
			return '?'
		}
		return r
	}, s)
	if s == "" {
		return "(sem nome)"
	}
	if len(utf16.Encode([]rune(s))) <= maxLabelValueLength {
		return s
	}
	n := 0
	var b strings.Builder
	for _, r := range s {
		w := len(utf16.Encode([]rune{r}))
		if n+w > maxLabelValueLength {
			break
		}
		n += w
		b.WriteRune(r)
	}
	return b.String()
}

// ValidateSample confere uma amostra contra o catálogo, como validateMetricSample da
// plataforma faz na ingestão. Lista vazia = válida.
func ValidateSample(s payload.TelemetrySample) []string {
	def, ok := catalog[s.Name]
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
		if v == "" || len(utf16.Encode([]rune(v))) > maxLabelValueLength || strings.ContainsFunc(v, isControl) {
			out = append(out, s.Name+": valor inválido no rótulo "+k)
		}
	}
	return out
}

func isControl(r rune) bool { return r < 0x20 || r == 0x7f }
