//go:build e2e

// Teste ponta a ponta do agente contra a plataforma real (API + Agent Gateway + VictoriaMetrics),
// rodado pelo scripts/vm-test.sh (passo agent_go_e2e). Fora dele não compila (build tag e2e).
//
// Ainda não há coletores (E09-10): o teste grava um lote de telemetria no buffer, como um
// coletor faria, e confere que o binário real o entrega. O resto é o caminho de produção:
// enroll com token de uso único → identity.json 0600 → heartbeat assinado → config remota →
// telemetria → parada com SIGTERM.
//
// Variáveis: ADVISOR_E2E_URL (ex.: http://app.localhost:8080), ADVISOR_E2E_TOKEN (aet_…),
// ADVISOR_E2E_AGENT_ID (o agente pré-cadastrado), ADVISOR_E2E_INSTANCE (instanceRef).
package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/identity"
	"advisor/agent/internal/payload"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func env(t *testing.T, k string) string {
	t.Helper()
	v := os.Getenv(k)
	if v == "" {
		t.Fatalf("variável %s ausente", k)
	}
	return v
}

func TestAgentAgainstPlatform(t *testing.T) {
	url, token := env(t, "ADVISOR_E2E_URL"), env(t, "ADVISOR_E2E_TOKEN")
	agentID, instance := env(t, "ADVISOR_E2E_AGENT_ID"), env(t, "ADVISOR_E2E_INSTANCE")

	dir := t.TempDir()
	bin := filepath.Join(dir, "advisor-agent")
	build := exec.Command("go", "build", "-trimpath", "-ldflags", "-X main.version=0.0.0-e2e", "-o", bin, "../cmd/advisor-agent")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	dataDir := filepath.Join(dir, "data")
	cfgPath := filepath.Join(dir, "agent.json")
	cfg := fmt.Sprintf(`{"platformUrl":%q,"dataDir":%q,"logLevel":"debug","transport":{"flushInterval":"1s"}}`, url, dataDir)
	if err := os.WriteFile(cfgPath, []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Enrollment com o token de uso único (pelo ambiente, como o instalador faz).
	enroll := exec.Command(bin, "enroll", "-config", cfgPath)
	enroll.Env = append(os.Environ(), "ADVISOR_AGENT_ENROLLMENT_TOKEN="+token)
	enrollOut, err := enroll.CombinedOutput()
	if err != nil {
		t.Fatalf("enroll: %v\n%s", err, enrollOut)
	}
	id, err := identity.Load(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if id.AgentID != agentID {
		t.Fatalf("agentId %s, esperado o pré-cadastrado %s", id.AgentID, agentID)
	}
	if fi, _ := os.Stat(identity.Path(dataDir)); fi.Mode().Perm() != 0o600 {
		t.Fatalf("identity.json com permissão %o", fi.Mode().Perm())
	}
	secret := id.Secret.Reveal()
	if strings.Contains(string(enrollOut), secret) {
		t.Fatal("enroll imprimiu o segredo")
	}
	t.Logf("enroll: %s", strings.TrimSpace(string(enrollOut)))

	// O mesmo token não vale duas vezes.
	again := exec.Command(bin, "enroll", "-config", cfgPath, "-token", token)
	againOut, err := again.CombinedOutput()
	if code := again.ProcessState.ExitCode(); err == nil || code != 1 || !strings.Contains(string(againOut), "já usado") {
		t.Fatalf("reuso do token: código %d\n%s", code, againOut)
	}

	// 2. Um lote no buffer, como um coletor gravaria (coletores chegam com E09-10).
	now := time.Now()
	batch, err := payload.NewTelemetryBatch(now, "0.0.0-e2e", []payload.TelemetryItem{{
		InstanceRef: instance,
		Collector:   "postgresql.sessions",
		CollectedAt: now,
		Metrics: []payload.TelemetrySample{{
			Name: "db_active_sessions", Type: "gauge", Value: 7, Unit: "sessions",
			Labels: map[string]string{"database": "go-e2e"},
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	item, err := payload.ToItem(batch)
	if err != nil {
		t.Fatal(err)
	}
	store, err := buffer.Open(dataDir, buffer.Options{MaxBytes: 64 << 20, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Enqueue(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	_ = store.Close()

	// 3. O agente real: heartbeat, config e entrega do lote; depois SIGTERM.
	var logs syncBuf
	run := exec.Command(bin, "-config", cfgPath)
	run.Stdout, run.Stderr = &logs, &logs
	if err := run.Start(); err != nil {
		t.Fatal(err)
	}
	want := []string{"config remota recebida", "telemetria aceita", batch.ID}
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		out := logs.String()
		if containsAll(out, want) {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	_ = run.Process.Signal(syscall.SIGTERM)
	done := make(chan error, 1)
	go func() { done <- run.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("agente não saiu limpo após SIGTERM: %v\n%s", err, logs.String())
		}
	case <-time.After(30 * time.Second):
		_ = run.Process.Kill()
		t.Fatalf("agente não parou em 30 s\n%s", logs.String())
	}
	out := logs.String()
	if !containsAll(out, append(want, "agente parado")) {
		t.Fatalf("logs sem %v:\n%s", want, out)
	}
	if strings.Contains(out, secret) {
		t.Fatal("segredo apareceu no log do agente")
	}
	if strings.Contains(out, `"level":"ERROR"`) {
		t.Fatalf("erro no log do agente:\n%s", out)
	}

	// O lote saiu do buffer.
	store, err = buffer.Open(dataDir, buffer.Options{MaxBytes: 64 << 20, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	st, _ := store.Stats(context.Background())
	if st.Items != 0 {
		t.Fatalf("buffer ainda com %d lotes", st.Items)
	}
	summary, _ := json.Marshal(map[string]any{"agentId": id.AgentID, "batchId": batch.ID})
	fmt.Println("E2E_RESULT", string(summary))
}

func containsAll(s string, subs []string) bool {
	for _, x := range subs {
		if !strings.Contains(s, x) {
			return false
		}
	}
	return true
}
