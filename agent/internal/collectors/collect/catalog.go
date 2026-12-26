// Package collect reúne o que os coletores de banco (SQL Server, PostgreSQL) têm em comum:
// o catálogo de métricas E10-01, a leitura dos valores devolvidos pelos drivers, o cabeçalho
// dos scripts de coleta e o estado de cada coletor para o heartbeat.
package collect

import (
	"fmt"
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
	// MaxPerDatabase: teto de séries por banco em cada item (métricas por objeto); 0 = sem teto.
	MaxPerDatabase int
	// Host: métrica do servidor (escopo host, T-121); vai na lista host do lote, nunca em items.
	Host bool
	// MaxPerHost: teto de séries por servidor em cada item (métricas host_* com rótulo).
	MaxPerHost int
}

// HostSeriesPerMetric acompanha HOST_SERIES_PER_METRIC (provisório, T-121).
const HostSeriesPerMetric = 20

// ObjectSeriesPerDatabase acompanha OBJECT_SERIES_PER_DATABASE (provisório, T-99): os scripts
// das métricas por objeto trazem só o top N (LIMIT) e a ingestão recusa o excedente.
const ObjectSeriesPerDatabase = 20

// CatalogVersion acompanha METRIC_CATALOG_VERSION.
const CatalogVersion = 1

// Catalog é o catálogo indexado pelo nome da métrica. Só leitura.
var Catalog = map[string]MetricDef{}

// catalogEntries: nome, tipo, unidade e rótulos permitidos (posicional, na ordem do catálogo).
var catalogEntries = []struct {
	name, typ, unit string
	labels          []string
	maxPerDB        int
}{
	{"db_up", "gauge", "bool", nil, 0},
	{"db_collector_up", "gauge", "bool", nil, 0},
	{"db_connections_total", "gauge", "connections", nil, 0},
	{"db_connections_max", "gauge", "connections", nil, 0},
	{"db_connections_usable_max", "gauge", "connections", nil, 0},
	{"db_active_sessions", "gauge", "sessions", []string{"database"}, 0},
	{"db_blocked_sessions", "gauge", "sessions", []string{"database"}, 0},
	{"db_deadlocks_total", "counter", "count", nil, 0},
	{"db_transactions_total", "counter", "count", []string{"database"}, 0},
	{"db_database_size_bytes", "gauge", "bytes", []string{"database"}, 0},
	{"db_database_state", "gauge", "count", []string{"database"}, 0},
	{"db_cache_hit_ratio", "gauge", "ratio", nil, 0},
	{"db_query_duration_ms", "gauge", "ms", []string{"database"}, 0},
	{"db_wait_duration_ms", "counter", "ms", []string{"wait_class"}, 0},
	{"db_cpu_usage_ratio", "gauge", "ratio", nil, 0},
	{"db_io_read_bytes_total", "counter", "bytes", []string{"database"}, 0},
	{"db_io_write_bytes_total", "counter", "bytes", []string{"database"}, 0},
	{"db_io_reads_total", "counter", "count", []string{"database"}, 0},
	{"db_io_writes_total", "counter", "count", []string{"database"}, 0},
	{"db_io_read_stall_ms_total", "counter", "ms", []string{"database"}, 0},
	{"db_io_write_stall_ms_total", "counter", "ms", []string{"database"}, 0},
	{"db_batch_requests_total", "counter", "count", nil, 0},
	{"db_page_life_expectancy_ms", "gauge", "ms", nil, 0},
	{"db_log_used_ratio", "gauge", "ratio", []string{"database"}, 0},
	{"db_log_reuse_wait", "gauge", "count", []string{"database"}, 0},
	{"db_server_memory_total_bytes", "gauge", "bytes", nil, 0},
	{"db_server_memory_available_bytes", "gauge", "bytes", nil, 0},
	{"db_volume_size_bytes", "gauge", "bytes", []string{"mount"}, ObjectSeriesPerDatabase},
	{"db_volume_available_bytes", "gauge", "bytes", []string{"mount"}, ObjectSeriesPerDatabase},
	{"db_tablespace_used_ratio", "gauge", "ratio", []string{"database", "tablespace", "contents"}, ObjectSeriesPerDatabase},
	{"db_tablespace_used_bytes", "gauge", "bytes", []string{"database", "tablespace", "contents"}, ObjectSeriesPerDatabase},
	{"db_statement_executions", "gauge", "count", []string{"database", "query_id"}, ObjectSeriesPerDatabase},
	{"db_statement_duration_ms", "gauge", "ms", []string{"database", "query_id"}, ObjectSeriesPerDatabase},
	{"db_statement_cpu_ms", "gauge", "ms", []string{"database", "query_id"}, ObjectSeriesPerDatabase},
	{"db_statement_logical_reads", "gauge", "count", []string{"database", "query_id"}, ObjectSeriesPerDatabase},
	{"db_table_seq_scans_total", "counter", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_seq_rows_read_total", "counter", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_index_scans_total", "counter", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_unused_indexes", "gauge", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_missing_index_uses_total", "counter", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_missing_index_impact_ratio", "gauge", "ratio", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_backup_recorded", "gauge", "bool", []string{"database", "routine"}, 0},
	{"db_backup_age_ms", "gauge", "ms", []string{"database", "routine"}, 0},
	{"db_backup_log_age_ms", "gauge", "ms", []string{"database"}, 0},
	{"db_backup_interval_ms", "gauge", "ms", []string{"database", "routine"}, 0},
	{"db_backup_last_run_ok", "gauge", "bool", []string{"database", "routine"}, 0},
	{"db_backup_kind_age_ms", "gauge", "ms", []string{"database", "kind"}, 0},
	{"db_backup_kind_duration_ms", "gauge", "ms", []string{"database", "kind"}, 0},
	{"db_backup_kind_interval_ms", "gauge", "ms", []string{"database", "kind"}, 0},
	{"db_backup_failures", "gauge", "count", []string{"database"}, 0},
	{"db_standby_count", "gauge", "count", nil, 0},
	{"db_standby_lag_ms", "gauge", "ms", []string{"standby"}, 0},
	{"db_standby_sync_age_ms", "gauge", "ms", []string{"standby"}, 0},
	{"db_standby_interval_ms", "gauge", "ms", []string{"standby"}, 0},
	{"db_standby_planned_delay_ms", "gauge", "ms", []string{"standby"}, 0},
	{"db_standby_destination_ok", "gauge", "bool", []string{"standby"}, 0},
	{"db_routine_count", "gauge", "count", []string{"database"}, 0},
	{"db_routine_state", "gauge", "count", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_last_run_age_ms", "gauge", "ms", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_last_run_ok", "gauge", "bool", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_duration_ms", "gauge", "ms", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_next_run_ms", "gauge", "ms", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_delay_ms", "gauge", "ms", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_interval_ms", "gauge", "ms", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_routine_failures", "gauge", "count", []string{"database", "routine"}, ObjectSeriesPerDatabase},
	{"db_table_stats_modified_rows", "gauge", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_live_rows", "gauge", "count", []string{"database", "table"}, ObjectSeriesPerDatabase},
	{"db_table_stats_age_ms", "gauge", "ms", []string{"database", "table"}, ObjectSeriesPerDatabase},
}

// hostEntries: métricas do servidor, na ordem do catálogo. label vazio = série única.
var hostEntries = []struct{ name, typ, unit, label string }{
	{"host_cpu_usage_ratio", "gauge", "ratio", ""},
	{"host_cpu_iowait_ratio", "gauge", "ratio", ""},
	{"host_load1", "gauge", "count", ""},
	{"host_cpu_count", "gauge", "count", ""},
	{"host_memory_total_bytes", "gauge", "bytes", ""},
	{"host_memory_available_bytes", "gauge", "bytes", ""},
	{"host_swap_total_bytes", "gauge", "bytes", ""},
	{"host_swap_used_bytes", "gauge", "bytes", ""},
	{"host_filesystem_size_bytes", "gauge", "bytes", "mount"},
	{"host_filesystem_available_bytes", "gauge", "bytes", "mount"},
	{"host_disk_read_bytes_total", "counter", "bytes", "device"},
	{"host_disk_written_bytes_total", "counter", "bytes", "device"},
	{"host_disk_busy_ms_total", "counter", "ms", "device"},
	{"host_network_received_bytes_total", "counter", "bytes", "interface"},
	{"host_network_sent_bytes_total", "counter", "bytes", "interface"},
	{"host_uptime_ms", "gauge", "ms", ""},
}

func init() {
	for _, e := range catalogEntries {
		Catalog[e.name] = MetricDef{Type: e.typ, Unit: e.unit, Labels: e.labels, MaxPerDatabase: e.maxPerDB}
	}
	for _, e := range hostEntries {
		def := MetricDef{Type: e.typ, Unit: e.unit, Host: true}
		if e.label != "" {
			def.Labels, def.MaxPerHost = []string{e.label}, HostSeriesPerMetric
		}
		Catalog[e.name] = def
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

// ValidateSample confere uma amostra de banco (item de items) contra o catálogo, como validateMetricSample da
// plataforma faz na ingestão. Lista vazia = válida.
func ValidateSample(s payload.TelemetrySample) []string { return validateSample(s, false) }

// ValidateHostSample é o mesmo para uma amostra do servidor (item da lista host).
func ValidateHostSample(s payload.TelemetrySample) []string { return validateSample(s, true) }

func validateSample(s payload.TelemetrySample, host bool) []string {
	def, ok := Catalog[s.Name]
	if !ok {
		return []string{"métrica fora do catálogo: " + s.Name}
	}
	var out []string
	if def.Host != host {
		out = append(out, s.Name+": escopo errado (banco vai em items; servidor, em host)")
	}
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

// ValidateCardinality confere o teto de séries por banco nas amostras de UM item, como
// validateMetricCardinality da plataforma faz na ingestão. Lista vazia = dentro do limite.
func ValidateCardinality(samples []payload.TelemetrySample) []string {
	type key struct{ name, database string }
	series := map[key]map[string]bool{}
	for _, s := range samples {
		def, ok := Catalog[s.Name]
		if !ok || def.MaxPerDatabase+def.MaxPerHost == 0 {
			continue
		}
		k := key{s.Name, s.Labels["database"]}
		if series[k] == nil {
			series[k] = map[string]bool{}
		}
		names := make([]string, 0, len(s.Labels))
		for l, v := range s.Labels {
			names = append(names, l+"="+v)
		}
		slices.Sort(names)
		series[k][strings.Join(names, "\x00")] = true
	}
	var out []string
	for k, set := range series {
		def := Catalog[k.name]
		if max := def.MaxPerDatabase + def.MaxPerHost; len(set) > max { // só um dos dois é usado
			out = append(out, fmt.Sprintf("%s tem %d séries no banco %q; máximo %d", k.name, len(set), k.database, max))
		}
	}
	slices.Sort(out)
	return out
}
