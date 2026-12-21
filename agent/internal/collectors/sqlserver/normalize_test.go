package sqlserver

import (
	"math"
	"testing"
	"time"
)

func TestQueryStoreAverage(t *testing.T) {
	prev := map[int64]qsTotals{1: {100, 1_000_000}, 2: {10, 50_000}}
	cases := []struct {
		name string
		prev map[int64]qsTotals
		cur  map[int64]qsTotals
		ms   float64
		ok   bool
	}{
		{"primeira coleta", nil, prev, 0, false},
		{"nada novo", prev, prev, 0, false},
		{"delta em intervalo existente", prev, map[int64]qsTotals{1: {150, 2_000_000}, 2: {10, 50_000}}, 20, true},
		{"intervalo novo", prev, map[int64]qsTotals{1: {100, 1_000_000}, 2: {10, 50_000}, 3: {4, 8_000}}, 2, true},
		{"intervalo antigo saiu da janela", prev, map[int64]qsTotals{2: {20, 150_000}}, 10, true},
		{"limpeza do Query Store (totais menores)", prev, map[int64]qsTotals{1: {5, 25_000}}, 5, true},
	}
	for _, c := range cases {
		ms, ok := queryStoreAverage(c.prev, c.cur)
		if ok != c.ok || math.Abs(ms-c.ms) > 1e-9 {
			t.Errorf("%s: (%v, %v), esperado (%v, %v)", c.name, ms, ok, c.ms, c.ok)
		}
	}
}

func TestNormDeadlocks(t *testing.T) {
	s, info, err := normDeadlocks([]Row{{"deadlocks_total": int64(5), "system_health_running": int64(1), "deadlock_reports": int64(2), "last_deadlock_utc": time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)}})
	if err != nil || len(s) != 1 || s[0].Value != 5 || s[0].Type != "counter" {
		t.Fatalf("%v %v", s, err)
	}
	if !info.SystemHealthRunning || info.Reports != 2 || info.Last.Hour() != 10 {
		t.Errorf("info: %+v", info)
	}
	if _, _, err := normDeadlocks(nil); err == nil {
		t.Error("sem linha (contador indisponível) deveria ser erro")
	}
	_, info, err = normDeadlocks([]Row{{"deadlocks_total": int64(0), "system_health_running": int64(0), "deadlock_reports": int64(0), "last_deadlock_utc": nil}})
	if err != nil || info.SystemHealthRunning || !info.Last.IsZero() {
		t.Errorf("system_health parada: %+v %v", info, err)
	}
}

func TestNumConversions(t *testing.T) {
	for _, v := range []any{int64(7), int32(7), 7.0, "7", []byte("7.000"), uint8(7)} {
		if f, ok := num(v); !ok || f != 7 {
			t.Errorf("%T: %v %v", v, f, ok)
		}
	}
	if _, ok := num(nil); ok {
		t.Error("nil não é número")
	}
	if _, err := need(Row{"x": "abc"}, "x"); err == nil {
		t.Error("texto não numérico deveria falhar")
	}
	if _, err := normSessions(nil); err == nil {
		t.Error("sessions sem linhas deveria falhar")
	}
}

func TestCapabilitiesChecks(t *testing.T) {
	c := Capabilities{Version: Version{Major: 18, Raw: "18.0.1.1"}, EngineEdition: 5, Edition: "SQL Azure", Sysadmin: true}
	if p := c.Check(); len(p) != 1 || p[0].Code != "UNSUPPORTED_EDITION" {
		t.Errorf("Azure SQL Database: %+v", p)
	}
	if w := c.Warnings(); len(w) != 2 {
		t.Errorf("avisos (versão não testada + sysadmin): %v", w)
	}
	if m := c.MissingPermissions(); m != nil {
		t.Errorf("sysadmin tem tudo: %v", m)
	}
	c = Capabilities{Version: Version{Major: 16}, EngineEdition: 2, Permissions: map[string]bool{"VIEW SERVER STATE": true, "CONNECT ANY DATABASE": true, "VIEW ANY DATABASE": true}}
	if m := c.MissingPermissions(); len(m) != 0 {
		t.Errorf("VIEW SERVER STATE cumpre VIEW SERVER PERFORMANCE STATE no 2022: %v", m)
	}
	c.Permissions = map[string]bool{"CONTROL SERVER": true}
	if m := c.MissingPermissions(); len(m) != 0 {
		t.Errorf("CONTROL SERVER implica todas: %v", m)
	}
	if v, err := ParseVersion("15.0.4415.2"); err != nil || v.Major != 15 || v.Build != 4415 {
		t.Errorf("ParseVersion: %+v %v", v, err)
	}
	if _, err := ParseVersion("abc"); err == nil {
		t.Error("versão inválida")
	}
	if QuoteName("a]b") != "[a]]b]" {
		t.Error("QuoteName")
	}
}
