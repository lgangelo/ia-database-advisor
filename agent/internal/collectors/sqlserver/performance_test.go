package sqlserver

import (
	"testing"

	"advisor/agent/internal/payload"
)

func values(s []payload.TelemetrySample) map[string]float64 {
	out := map[string]float64{}
	for _, m := range s {
		out[m.Name+"/"+m.Labels["database"]] = m.Value
	}
	return out
}

func TestNormPerformance(t *testing.T) {
	counter := func(name string, v int64) Row { return Row{"counter": name, "value": v} }
	s, err := normPerformance([]Row{
		counter("cache_hits", 990), counter("cache_base", 1000), counter("page_life_seconds", 300),
		{"counter": "transactions", "database_name": "app", "value": int64(42)},
	})
	got := values(s)
	if err != nil || len(s) != 3 || got["db_cache_hit_ratio/"] != 0.99 || got["db_page_life_expectancy_ms/"] != 300000 || got["db_transactions_total/app"] != 42 {
		t.Errorf("%v %v", got, err)
	}
	// Base zero (nenhuma leitura) não vira 0% nem divisão por zero.
	s, err = normPerformance([]Row{counter("cache_hits", 0), counter("cache_base", 0)})
	if err != nil || len(s) != 0 {
		t.Errorf("base zero: %v %v", s, err)
	}
	// O contador e a base são lidos em instantes diferentes: a razão nunca passa de 1.
	s, _ = normPerformance([]Row{counter("cache_hits", 1001), counter("cache_base", 1000)})
	if len(s) != 1 || s[0].Value != 1 {
		t.Errorf("razão acima de 1: %v", s)
	}
	if _, err := normPerformance(nil); err == nil {
		t.Error("contadores desativados deveriam ser erro, não zero")
	}
}

func TestCPUUsage(t *testing.T) {
	prev := cpuTotals{processMs: 10_000, clockMs: 1_000_000, startedMs: 900, cpus: 4}
	cases := []struct {
		name string
		prev cpuTotals
		cur  cpuTotals
		want float64
		ok   bool
	}{
		{"primeira coleta", cpuTotals{}, prev, 0, false},
		{"metade de 4 processadores em 60 s", prev, cpuTotals{130_000, 1_060_000, 900, 4}, 0.5, true},
		{"parado", prev, cpuTotals{10_000, 1_060_000, 900, 4}, 0, true},
		{"nunca passa de 100%", prev, cpuTotals{300_000, 1_060_000, 900, 4}, 1, true},
		{"SQL Server reiniciado", prev, cpuTotals{500, 1_060_000, 900, 4}, 0, false},
		{"reiniciado, mas já com mais CPU que antes", prev, cpuTotals{20_000, 1_060_000, 1_005_000, 4}, 0, false},
		{"servidor reiniciado", prev, cpuTotals{20_000, 5_000, 900, 4}, 0, false},
		{"sem leitura de CPU", prev, cpuTotals{}, 0, false},
	}
	for _, c := range cases {
		if got, ok := cpuUsage(c.prev, c.cur); ok != c.ok || got != c.want {
			t.Errorf("%s: (%v, %v), esperado (%v, %v)", c.name, got, ok, c.want, c.ok)
		}
	}
}

func TestNormTransactionLog(t *testing.T) {
	s, err := normTransactionLog([]Row{
		{"database_name": "app", "log_reuse_wait": int64(2), "log_size_kb": int64(1000), "log_used_kb": int64(250)},
		{"database_name": "sem_contador", "log_reuse_wait": int64(0), "log_size_kb": nil, "log_used_kb": nil},
		{"database_name": "vazio", "log_reuse_wait": nil, "log_size_kb": int64(0), "log_used_kb": int64(0)},
	})
	got := values(s)
	if err != nil || len(s) != 3 || got["db_log_used_ratio/app"] != 0.25 || got["db_log_reuse_wait/app"] != 2 {
		t.Errorf("%v %v", got, err)
	}
	if _, ok := got["db_log_reuse_wait/sem_contador"]; !ok {
		t.Error("o motivo não depende do contador de tamanho")
	}
}
