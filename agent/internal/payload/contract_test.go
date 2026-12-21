package payload

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

const validFixtures = "../../../packages/contracts/fixtures/agent/valid"

// TestContractFixtures: cada struct Go aceita as fixtures válidas do contrato sem campo
// desconhecido e serializa de volta o mesmo JSON.
func TestContractFixtures(t *testing.T) {
	types := map[string]func() any{
		"enroll-request":     func() any { return &EnrollRequest{} },
		"enroll-response":    func() any { return &EnrollResponse{} },
		"heartbeat-request":  func() any { return &HeartbeatRequest{} },
		"heartbeat-response": func() any { return &HeartbeatResponse{} },
		"config-response":    func() any { return &AgentConfig{} },
		"telemetry-batch":    func() any { return &TelemetryBatch{} },
		"telemetry-accepted": func() any { return &TelemetryAccepted{} },
	}
	for dir, newValue := range types {
		files, _ := filepath.Glob(filepath.Join(validFixtures, dir, "*.json"))
		if len(files) == 0 {
			t.Errorf("%s: nenhuma fixture encontrada", dir)
			continue
		}
		for _, f := range files {
			t.Run(dir+"/"+filepath.Base(f), func(t *testing.T) {
				raw, err := os.ReadFile(f)
				if err != nil {
					t.Fatal(err)
				}
				v := newValue()
				dec := json.NewDecoder(bytes.NewReader(raw))
				dec.DisallowUnknownFields()
				if err := dec.Decode(v); err != nil {
					t.Fatalf("struct Go não aceita a fixture: %v", err)
				}
				out, err := json.Marshal(v)
				if err != nil {
					t.Fatal(err)
				}
				var want, got any
				_ = json.Unmarshal(raw, &want)
				_ = json.Unmarshal(out, &got)
				if !reflect.DeepEqual(want, got) {
					t.Fatalf("serialização diverge:\nesperado %s\nobtido   %s", raw, out)
				}
			})
		}
	}
}
