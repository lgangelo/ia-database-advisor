package hostmetrics

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

type memSink struct{ items []buffer.Item }

func (m *memSink) Enqueue(_ context.Context, it buffer.Item) (int, error) {
	m.items = append(m.items, it)
	return 0, nil
}

func testCollector(t *testing.T, statfs func(string) (Usage, error), on *bool) (*Collector, *memSink, *bytes.Buffer) {
	t.Helper()
	sink, logs := &memSink{}, &bytes.Buffer{}
	return New(Options{
		Sink: sink, AgentVersion: "0.2.0", Log: slog.New(slog.NewTextHandler(logs, nil)),
		Setting: func() (time.Duration, bool) { return 90 * time.Second, *on },
		reader:  &Reader{proc: testProc, prober: newProber(statfs)},
	}), sink, logs
}

func decodeBatch(t *testing.T, it buffer.Item) payload.TelemetryBatch {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(it.Body))
	if err != nil {
		t.Fatal(err)
	}
	var b payload.TelemetryBatch
	if err := json.NewDecoder(zr).Decode(&b); err != nil {
		t.Fatal(err)
	}
	return b
}

func sized(string) (Usage, error) { return Usage{TotalBytes: 100, AvailableBytes: 30}, nil }

func assertHostCatalog(t *testing.T, items []payload.TelemetryHostItem) {
	t.Helper()
	for _, it := range items {
		if p := collect.ValidateCardinality(it.Metrics); len(p) > 0 {
			t.Error(p)
		}
		for _, s := range it.Metrics {
			if p := collect.ValidateHostSample(s); len(p) > 0 {
				t.Errorf("%s: %v", it.Collector, p)
			}
		}
	}
}

func values(items []payload.TelemetryHostItem) map[string]float64 {
	out := map[string]float64{}
	for _, it := range items {
		for _, s := range it.Metrics {
			key := s.Name
			for _, v := range s.Labels {
				key += "/" + v
			}
			out[key] = s.Value
		}
	}
	return out
}

func TestOffUntilRemoteConfigTurnsOn(t *testing.T) {
	on := false
	c, sink, _ := testCollector(t, sized, &on)
	if d := c.Task().IntervalFn(); d != idleInterval {
		t.Errorf("desligada: intervalo %s", d)
	}
	if err := c.run(context.Background()); err != nil || len(sink.items) != 0 || len(c.HeartbeatStatuses()) != 0 {
		t.Fatalf("desligada não pode coletar: %v %v", err, sink.items)
	}
	on = true
	if d := c.Task().IntervalFn(); d != 90*time.Second {
		t.Errorf("ligada: intervalo %s", d)
	}
	if err := c.run(context.Background()); err != nil || len(sink.items) != 1 {
		t.Fatalf("ligada: %v, %d lotes", err, len(sink.items))
	}
	b := decodeBatch(t, sink.items[0])
	if b.Items == nil || len(b.Items) != 0 || len(b.Host) != len(Collectors) {
		t.Fatalf("lote: items=%v host=%d", b.Items, len(b.Host))
	}
	assertHostCatalog(t, b.Host)
	v := values(b.Host)
	if _, ok := v["host_cpu_usage_ratio"]; ok {
		t.Error("a primeira coleta não pode mandar uso de CPU")
	}
	for name, want := range map[string]float64{
		"host_cpu_count": 2, "host_load1": 0.52, "host_uptime_ms": 86400250,
		"host_swap_used_bytes":                          1024000 * 1024,
		"host_filesystem_available_bytes//u01/ora data": 30,
		"host_disk_busy_ms_total/sda":                   1200,
		"host_network_received_bytes_total/eth0":        123456789,
	} {
		if got, ok := v[name]; !ok || got != want {
			t.Errorf("%s = %v (presente: %v), esperado %v", name, got, ok, want)
		}
	}
	for _, s := range c.HeartbeatStatuses() {
		if s.InstanceRef != nil || s.State != collect.StateOK || s.LastError != nil || s.LastSuccessAt == nil {
			t.Errorf("estado: %+v", s)
		}
	}

	c.o.reader.last.Idle -= 100
	_ = c.run(context.Background())
	if got, ok := values(decodeBatch(t, sink.items[1]).Host)["host_cpu_usage_ratio"]; !ok || got != 0 {
		t.Errorf("segunda coleta: uso de CPU %v, presente %v", got, ok)
	}

	on = false
	_ = c.run(context.Background())
	if len(sink.items) != 2 || len(c.HeartbeatStatuses()) != 0 || c.o.reader.last != nil {
		t.Error("desligar pela config remota precisa parar a coleta e recomeçar a CPU")
	}
}

func TestOmissionsReachHeartbeatAndLogOnce(t *testing.T) {
	on := true
	c, _, logs := testCollector(t, func(p string) (Usage, error) {
		if p == "/mnt/backup" {
			return Usage{}, errStatfsTimeout
		}
		return sized(p)
	}, &on)
	for range 3 {
		if err := c.run(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if n := strings.Count(logs.String(), "métricas do servidor omitidas"); n != 1 {
		t.Errorf("o mesmo motivo apareceu %d vezes no log", n)
	}
	for _, s := range c.HeartbeatStatuses() {
		if s.ID != CollectorFilesystem {
			continue
		}
		if s.State != collect.StateOK || s.LastError == nil || s.LastError.Code != CodePartial || !strings.Contains(s.LastError.Message, "/mnt/backup") {
			t.Errorf("estado parcial: %+v %+v", s, s.LastError)
		}
	}
}

func TestNothingReadable(t *testing.T) {
	on := true
	c, sink, _ := testCollector(t, sized, &on)
	c.o.reader.proc = t.TempDir()
	if err := c.run(context.Background()); err != nil {
		t.Fatalf("falha de leitura não é erro da tarefa: %v", err)
	}
	if len(sink.items) != 0 {
		t.Error("sem leitura não há lote")
	}
	for _, s := range c.HeartbeatStatuses() {
		if s.State != collect.StateError || s.LastError == nil || s.LastError.Code != CodeReadFailed || s.LastSuccessAt != nil {
			t.Errorf("estado: %+v", s)
		}
	}
}

func TestSeriesLimitKeepsTheLargest(t *testing.T) {
	var s Snapshot
	for i := range collect.HostSeriesPerMetric + 5 {
		s.Disks = append(s.Disks, Disk{Device: fmt.Sprintf("sd%02d", i), ReadBytes: uint64(i)})
	}
	items, omitted := Items(s, time.Now())
	assertHostCatalog(t, items)
	v := values(items)
	if _, ok := v["host_disk_read_bytes_total/sd04"]; ok {
		t.Error("os menores deveriam ficar de fora")
	}
	if _, ok := v["host_disk_read_bytes_total/sd05"]; !ok {
		t.Error("os maiores deveriam ficar")
	}
	if len(omitted) != 1 || omitted[0].What != "5 menores" {
		t.Errorf("omissões: %+v", omitted)
	}
}
