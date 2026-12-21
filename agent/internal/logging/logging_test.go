package logging

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

const secretValue = "s3nh4-muito-secreta"

func TestSecretNeverPrintedInPlainText(t *testing.T) {
	s := NewSecret(secretValue)
	outputs := []string{
		s.String(),
		fmt.Sprintf("%v", s),
		fmt.Sprintf("%s", s),
		fmt.Sprintf("%+v", struct{ S Secret }{s}),
		fmt.Sprintf("%#v", s),
	}
	b, err := json.Marshal(struct{ Credential Secret }{s})
	if err != nil {
		t.Fatal(err)
	}
	outputs = append(outputs, string(b))
	for _, o := range outputs {
		if strings.Contains(o, secretValue) {
			t.Fatalf("segredo vazou: %q", o)
		}
	}
	if s.Reveal() != secretValue {
		t.Fatal("Reveal deve devolver o valor real")
	}
}

func TestSecretUnmarshal(t *testing.T) {
	var v struct{ Token Secret }
	if err := json.Unmarshal([]byte(`{"Token":"abc"}`), &v); err != nil {
		t.Fatal(err)
	}
	if v.Token.Reveal() != "abc" || v.Token.Empty() {
		t.Fatal("UnmarshalJSON não leu o segredo")
	}
}

func TestLoggerMasksSecretsAndSensitiveKeys(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, slog.LevelDebug, "0.1.0-test")

	log.Info("evento",
		"credential", NewSecret(secretValue),
		"password", secretValue, // string pura com nome sensível
		"db_password", secretValue,
		"Authorization", "Agent abc."+secretValue,
		"endpoint", "https://user:"+secretValue+"@plataforma.exemplo/agent/v1/x?token="+secretValue,
		"inner", slog.GroupValue(slog.String("apiKey", secretValue)),
		"err", errors.New("falha qualquer"),
		"batches", 3,
	)
	out := buf.String()
	if strings.Contains(out, secretValue) {
		t.Fatalf("segredo vazou no log: %s", out)
	}
	var m map[string]any
	if err := json.Unmarshal(buf.Bytes(), &m); err != nil {
		t.Fatalf("log não é JSON: %v", err)
	}
	if m["service"] != "advisor-agent" || m["version"] != "0.1.0-test" {
		t.Fatalf("campos fixos ausentes: %v", m)
	}
	if m["endpoint"] != "https://plataforma.exemplo/agent/v1/x" {
		t.Fatalf("URL não foi limpa: %v", m["endpoint"])
	}
	if m["batches"] != float64(3) {
		t.Fatalf("campo comum alterado: %v", m["batches"])
	}
}

func TestLevel(t *testing.T) {
	for _, s := range []string{"debug", "info", "warn", "error", "INFO"} {
		if _, err := Level(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	if _, err := Level("barulhento"); err == nil {
		t.Fatal("nível inválido deveria falhar")
	}
}

func TestIsSensitiveKey(t *testing.T) {
	for _, k := range []string{"password", "DB_PASSWORD", "enrollmentToken", "hmacKey", "dsn"} {
		if !IsSensitiveKey(k) {
			t.Fatalf("%s deveria ser sensível", k)
		}
	}
	for _, k := range []string{"batchId", "collector", "attempt", "status"} {
		if IsSensitiveKey(k) {
			t.Fatalf("%s não deveria ser sensível", k)
		}
	}
}
