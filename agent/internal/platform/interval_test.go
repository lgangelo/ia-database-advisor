package platform

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/logging"
	"advisor/agent/internal/payload"
)

const refA = "0193f6c2-7a1b-7c3d-8e4f-00000000000a"

func cfgWith(minS, maxS int, instances ...payload.InstanceConfig) *payload.AgentConfig {
	return &payload.AgentConfig{ConfigVersion: "abcdef0123456789",
		Collection: payload.CollectionLimits{MinIntervalSeconds: minS, MaxIntervalSeconds: maxS}, Instances: instances}
}

func TestCollectionInterval(t *testing.T) {
	var logs bytes.Buffer
	s := &Session{Log: logging.New(&logs, slog.LevelDebug, "1.0.0")}
	local := 60 * time.Second
	inst := func(sec int) payload.InstanceConfig {
		return payload.InstanceConfig{InstanceRef: refA, Engine: "postgresql", CollectionIntervalSeconds: sec}
	}
	cases := []struct {
		name string
		cfg  *payload.AgentConfig
		want time.Duration
	}{
		{"sem config: o local", nil, 60 * time.Second},
		{"config sem o banco: o local", cfgWith(15, 3600), 60 * time.Second},
		{"config com o banco: o remoto", cfgWith(15, 3600, inst(30)), 30 * time.Second},
		{"remoto abaixo do mínimo da config", cfgWith(120, 3600, inst(30)), 120 * time.Second},
		{"remoto acima do máximo da config", cfgWith(15, 300, inst(900)), 300 * time.Second},
		{"local fora dos limites da config", cfgWith(15, 30), 30 * time.Second},
		{"limites da config inválidos: só os do contrato", cfgWith(600, 60, inst(5)), MinCollectionInterval},
		{"remoto acima do contrato", cfgWith(0, 0, inst(7200)), MaxCollectionInterval},
		{"outro banco na config: o local", cfgWith(15, 3600, payload.InstanceConfig{InstanceRef: "outro", CollectionIntervalSeconds: 15}), 60 * time.Second},
	}
	for _, c := range cases {
		s.mu.Lock()
		s.config = c.cfg
		s.mu.Unlock()
		if got := s.CollectionInterval(refA, local); got != c.want {
			t.Errorf("%s: %v, esperado %v", c.name, got, c.want)
		}
	}
	if got := s.CollectionInterval(refA, 5*time.Second); got != MinCollectionInterval {
		t.Errorf("local abaixo do contrato: %v", got)
	}
	if !strings.Contains(logs.String(), "intervalo de coleta alterado") || !strings.Contains(logs.String(), `"source":"remota"`) {
		t.Errorf("mudança não registrada no log:\n%s", logs.String())
	}
}

func TestHeartbeatIntervalLimits(t *testing.T) {
	var logs bytes.Buffer
	s := &Session{Log: logging.New(&logs, slog.LevelDebug, "1.0.0")}
	if got := s.HeartbeatInterval(); got != DefaultHeartbeatInterval {
		t.Fatalf("padrão = %s, esperado %s", got, DefaultHeartbeatInterval)
	}
	s.SetHeartbeatInterval(20 * time.Second)
	for _, bad := range []time.Duration{time.Second, 14 * time.Second, time.Hour + time.Second, 24 * time.Hour} {
		s.SetHeartbeatInterval(bad)
		if got := s.HeartbeatInterval(); got != 20*time.Second {
			t.Fatalf("SetHeartbeatInterval(%s): intervalo = %s, esperado manter 20s", bad, got)
		}
	}
	if !strings.Contains(logs.String(), "intervalo de heartbeat fora dos limites ignorado") {
		t.Fatalf("valor fora da faixa sem aviso no log: %s", logs.String())
	}
	for _, ok := range []time.Duration{MinHeartbeatInterval, MaxHeartbeatInterval} {
		s.SetHeartbeatInterval(ok)
		if got := s.HeartbeatInterval(); got != ok {
			t.Fatalf("SetHeartbeatInterval(%s) nos limites: intervalo = %s", ok, got)
		}
	}
}

func TestHostMetricsSetting(t *testing.T) {
	s := &Session{}
	with := func(h *payload.HostMetricsConfig) *payload.AgentConfig { return &payload.AgentConfig{HostMetrics: h} }
	cases := []struct {
		name string
		cfg  *payload.AgentConfig
		want time.Duration
		on   bool
	}{
		{"sem config", nil, 0, false},
		{"plataforma antiga, sem o campo", with(nil), 0, false},
		{"desligada", with(&payload.HostMetricsConfig{IntervalSeconds: 60}), 0, false},
		{"ligada", with(&payload.HostMetricsConfig{Enabled: true, IntervalSeconds: 60}), time.Minute, true},
		{"abaixo do contrato", with(&payload.HostMetricsConfig{Enabled: true, IntervalSeconds: 1}), MinCollectionInterval, true},
		{"acima do contrato", with(&payload.HostMetricsConfig{Enabled: true, IntervalSeconds: 90000}), MaxCollectionInterval, true},
	}
	for _, c := range cases {
		s.config = c.cfg
		if d, on := s.HostMetrics(); d != c.want || on != c.on {
			t.Errorf("%s: %s %v, esperado %s %v", c.name, d, on, c.want, c.on)
		}
	}
}

func TestHostStatusComesLastAndIsNotADatabase(t *testing.T) {
	s := &Session{}
	s.SetHostStatus(func() []payload.CollectorStatus { return []payload.CollectorStatus{{ID: "host.cpu"}} })
	if len(s.collectors) != 0 {
		t.Error("coletor do servidor não pode contar como banco cadastrado")
	}
	s.AddCollectorStatus(func() []payload.CollectorStatus { return []payload.CollectorStatus{{ID: "postgresql.instance"}} })
	got := s.collectorStatuses()
	if len(got) != 2 || got[0].ID != "postgresql.instance" || got[1].ID != "host.cpu" {
		t.Errorf("estados: %+v", got)
	}
}
