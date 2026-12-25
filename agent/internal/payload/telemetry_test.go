package payload

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Fixtures do contrato (E09-01), relativas a agent/internal/payload. O vm-test.sh e o CI
// copiam packages/contracts/fixtures/agent junto com agent/.
const contractFixtures = "../../../packages/contracts/fixtures/agent/valid/telemetry-batch"

func TestTelemetryMatchesContractFixtures(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(contractFixtures, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatalf("nenhuma fixture de telemetria em %s", contractFixtures)
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			raw, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			var b TelemetryBatch
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&b); err != nil {
				t.Fatalf("struct Go não aceita a fixture do contrato: %v", err)
			}
			out, err := b.Encode()
			if err != nil {
				t.Fatal(err)
			}
			var want, got any
			_ = json.Unmarshal(raw, &want)
			_ = json.Unmarshal(out, &got)
			if !reflect.DeepEqual(want, got) {
				t.Fatalf("serialização diverge do contrato:\nesperado %s\nobtido   %s", raw, out)
			}
		})
	}
}

func TestNewTelemetryBatch(t *testing.T) {
	now := time.Date(2026, 12, 20, 11, 0, 5, 123e6, time.FixedZone("BRT", -3*3600))
	b, err := NewTelemetryBatch(now, "0.1.0", []TelemetryItem{{
		InstanceRef: "0193f6a0-1111-7222-8333-444455556666",
		Collector:   "sqlserver.sessions",
		CollectedAt: now,
		Metrics:     []TelemetrySample{{Name: "db_active_sessions", Type: "gauge", Value: 3, Unit: "sessions"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !uuidV7.MatchString(b.BatchID()) || b.Kind() != KindTelemetry || b.SchemaVersion != 1 {
		t.Fatalf("%+v", b)
	}
	body, _ := b.Encode()
	s := string(body)
	for _, want := range []string{`"sentAt":"2026-12-20T14:00:05Z"`, `"labels":{}`, `"collectedAt":"2026-12-20T14:00:05.123Z"`} {
		if !strings.Contains(s, want) {
			t.Errorf("JSON sem %s: %s", want, s)
		}
	}
	it, err := ToItem(b)
	if err != nil || it.ID != b.BatchID() || it.Kind != "telemetry" {
		t.Fatalf("%+v %v", it, err)
	}
	if _, err := NewTelemetryBatch(now, "0.1.0", nil); err == nil {
		t.Fatal("lote vazio deveria falhar")
	}
}

func TestNewHostBatch(t *testing.T) {
	b, err := NewHostBatch(time.Now(), "0.2.0", []TelemetryHostItem{{Collector: "host.uptime", CollectedAt: time.Now().UTC()}})
	if err != nil {
		t.Fatal(err)
	}
	if b.Kind() != KindHostTelemetry {
		t.Errorf("tipo do lote: %s", b.Kind())
	}
	body, _ := b.Encode()
	if s := string(body); !strings.Contains(s, `"items":[]`) || strings.Contains(s, "instanceRef") {
		t.Errorf("lote do servidor: %s", s)
	}
	if _, err := NewHostBatch(time.Now(), "0.2.0", nil); err == nil {
		t.Error("lote vazio deveria falhar")
	}
}
