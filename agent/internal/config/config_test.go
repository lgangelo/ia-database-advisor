package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func env(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func writeFile(t *testing.T, content string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func absDir(t *testing.T) string {
	t.Helper()
	return t.TempDir()
}

func TestLoadFileAndDefaults(t *testing.T) {
	dir := absDir(t)
	p := writeFile(t, `{
		"platformUrl": "https://advisor-app.exemplo.com.br",
		"dataDir": `+quote(dir)+`,
		"buffer": { "maxAge": "48h" },
		"transport": { "flushInterval": "10s" }
	}`)
	cfg, err := Load(p, env(nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Buffer.MaxAge.D() != 48*time.Hour {
		t.Fatalf("maxAge = %s", cfg.Buffer.MaxAge.D())
	}
	if cfg.Transport.FlushInterval.D() != 10*time.Second {
		t.Fatalf("flushInterval = %s", cfg.Transport.FlushInterval.D())
	}
	if cfg.Buffer.MaxBytes != DefaultBufferBytes {
		t.Fatalf("padrão de maxBytes não aplicado: %d", cfg.Buffer.MaxBytes)
	}
	if cfg.Transport.BreakerFailures != 5 {
		t.Fatal("padrão do circuit breaker não aplicado")
	}
}

func TestEnvOverridesFile(t *testing.T) {
	dir := absDir(t)
	p := writeFile(t, `{"platformUrl":"https://a.exemplo","dataDir":`+quote(dir)+`}`)
	cfg, err := Load(p, env(map[string]string{
		"ADVISOR_AGENT_PLATFORM_URL":     "https://b.exemplo",
		"ADVISOR_AGENT_LOG_LEVEL":        "debug",
		"ADVISOR_AGENT_BUFFER_MAX_BYTES": "33554432",
		"ADVISOR_AGENT_BUFFER_MAX_AGE":   "36h",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PlatformURL != "https://b.exemplo" || cfg.LogLevel != "debug" ||
		cfg.Buffer.MaxBytes != 32<<20 || cfg.Buffer.MaxAge.D() != 36*time.Hour {
		t.Fatalf("ambiente não sobrescreveu: %+v", cfg)
	}
}

func TestMissingFileUsesDefaultsAndEnv(t *testing.T) {
	cfg, err := Load(filepath.Join(t.TempDir(), "nao-existe.json"), env(map[string]string{
		"ADVISOR_AGENT_PLATFORM_URL": "https://a.exemplo",
		"ADVISOR_AGENT_DATA_DIR":     absDir(t),
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PlatformURL != "https://a.exemplo" {
		t.Fatal("ambiente ignorado")
	}
}

func TestUnknownFieldRejected(t *testing.T) {
	p := writeFile(t, `{"platformUrl":"https://a.exemplo","dataDir":`+quote(absDir(t))+`,"senhaDoBanco":"x"}`)
	_, err := Load(p, env(nil))
	if err == nil || !strings.Contains(err.Error(), "senhaDoBanco") {
		t.Fatalf("campo desconhecido deveria falhar: %v", err)
	}
}

func TestValidationCollectsAllErrors(t *testing.T) {
	c := Default()
	c.PlatformURL = "ftp://x"
	c.DataDir = "relativo"
	c.LogLevel = "alto"
	c.Buffer.MaxBytes = 1
	c.Buffer.MaxAge = Duration(time.Hour) // menos que 24 h
	c.Scheduler.Jitter = 0.9
	err := c.Validate()
	if err == nil {
		t.Fatal("deveria falhar")
	}
	for _, want := range []string{"platformUrl", "dataDir", "logLevel", "buffer.maxBytes", "buffer.maxAge", "scheduler.jitter"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("mensagem sem %q: %v", want, err)
		}
	}
}

func TestPlatformURL(t *testing.T) {
	ok := []string{"https://a.exemplo", "https://a.exemplo:8443/base", "http://localhost:8080", "http://127.0.0.1:1", "http://app.localhost:8080"}
	for _, u := range ok {
		if err := ValidatePlatformURL(u); err != nil {
			t.Errorf("%s: %v", u, err)
		}
	}
	bad := []string{"", "http://a.exemplo", "http://localhost.a.exemplo", "http://applocalhost", "https://user:pw@a.exemplo", "https://a.exemplo/?token=x", "ws://a", "nada"}
	for _, u := range bad {
		if err := ValidatePlatformURL(u); err == nil {
			t.Errorf("%q deveria ser recusada", u)
		}
	}
}

func TestDurationJSON(t *testing.T) {
	var d Duration
	if err := d.UnmarshalJSON([]byte(`"90s"`)); err != nil || d.D() != 90*time.Second {
		t.Fatalf("%v %s", err, d.D())
	}
	if err := d.UnmarshalJSON([]byte(`90`)); err == nil {
		t.Fatal("número sem unidade deveria falhar")
	}
	b, _ := Duration(time.Minute).MarshalJSON()
	if string(b) != `"1m0s"` {
		t.Fatalf("%s", b)
	}
}

func quote(s string) string {
	return `"` + strings.ReplaceAll(s, `\`, `\\`) + `"`
}
