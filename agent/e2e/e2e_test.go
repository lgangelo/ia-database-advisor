//go:build e2e

// Teste ponta a ponta do agente contra a plataforma real (API + Agent Gateway + VictoriaMetrics),
// rodado pelo scripts/vm-test.sh (passo agent_go_e2e). Fora dele não compila (build tag e2e).
//
// Ainda não há coletores (E09-10): o teste grava um lote de telemetria no buffer, como um
// coletor faria, e confere que o binário real o entrega. O resto é o caminho de produção:
// enroll com token de uso único → identity.json 0600 → heartbeat assinado → config remota →
// telemetria → parada com SIGTERM → reuso do token revoga a credencial (o agente registra isso).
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
	// Backoff e resfriamento curtos: a fase de queda da plataforma (3b) não espera minutos.
	cfg := fmt.Sprintf(`{"platformUrl":%q,"dataDir":%q,"logLevel":"debug",`+
		`"transport":{"flushInterval":"1s","backoffMax":"5s","breakerCooldown":"2s"}}`, url, dataDir)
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
	if missing := missingFrom(out, append(want, "agente parado")); len(missing) > 0 {
		t.Fatalf("logs sem %q\n--- log completo do agente ---\n%s--- fim do log ---", missing, out)
	}
	if strings.Contains(out, secret) {
		t.Fatal("segredo apareceu no log do agente")
	}
	if strings.Contains(out, `"level":"ERROR"`) {
		t.Fatalf("erro no log do agente\n--- log completo do agente ---\n%s--- fim do log ---", out)
	}

	// O lote saiu do buffer.
	store, err = buffer.Open(dataDir, buffer.Options{MaxBytes: 64 << 20, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := store.Stats(context.Background())
	_ = store.Close()
	if st.Items != 0 {
		t.Fatalf("buffer ainda com %d lotes", st.Items)
	}

	// 3b. Restart e queda da plataforma (E09-17), só no vm-test, que para a api do compose.
	var outageID string
	if sig := os.Getenv("ADVISOR_E2E_SIGNAL_DIR"); sig != "" {
		outageID = outageAndRestart(t, sig, bin, cfgPath, dataDir, instance, batch.ID, secret)
	}

	// 4. O mesmo token não vale duas vezes, e o reuso revoga a credencial emitida no primeiro uso
	// (quem reusa pode ter copiado o comando). Por isso fica no fim: o agente seguinte é recusado.
	again := exec.Command(bin, "enroll", "-config", cfgPath, "-token", token)
	againOut, err := again.CombinedOutput()
	if code := again.ProcessState.ExitCode(); err == nil || code != 1 || !strings.Contains(string(againOut), "já usado") {
		t.Fatalf("reuso do token: código %d\n%s", code, againOut)
	}
	var revoked syncBuf
	rerun := exec.Command(bin, "-config", cfgPath)
	rerun.Stdout, rerun.Stderr = &revoked, &revoked
	if err := rerun.Start(); err != nil {
		t.Fatal(err)
	}
	const revokedMsg = "agente revogado no app"
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		if strings.Contains(revoked.String(), revokedMsg) {
			break
		}
	}
	_ = rerun.Process.Signal(syscall.SIGTERM)
	waitDone := make(chan struct{})
	go func() { _ = rerun.Wait(); close(waitDone) }()
	select {
	case <-waitDone:
	case <-time.After(30 * time.Second):
		_ = rerun.Process.Kill()
	}
	if out := revoked.String(); !strings.Contains(out, revokedMsg) {
		t.Fatalf("após o reuso do token, o agente não registrou a revogação\n--- log completo do agente ---\n%s--- fim do log ---", out)
	}
	summary, _ := json.Marshal(map[string]any{"agentId": id.AgentID, "batchId": batch.ID, "outageBatchId": outageID})
	fmt.Println("E2E_RESULT", string(summary))
}

func containsAll(s string, subs []string) bool { return len(missingFrom(s, subs)) == 0 }

// missingFrom devolve os trechos de subs que não aparecem em s.
func missingFrom(s string, subs []string) []string {
	var missing []string
	for _, x := range subs {
		if !strings.Contains(s, x) {
			missing = append(missing, x)
		}
	}
	return missing
}

// outageAndRestart é a fase 3b (E09-17): restart do agente com a plataforma fora do ar. A
// coordenação com o vm-test é por arquivos em sig: o teste cria "ready"; o vm-test para a api e
// cria "down"; o teste grava um lote novo no buffer, sobe o agente e, quando ele registra a
// falha de envio, cria "retrying"; o vm-test sobe a api de novo. O lote novo precisa chegar
// sozinho e uma vez só, e o lote aceito antes do restart (acceptedID) não pode ser reenviado.
// Devolve o batchId do lote novo (o vm-test confere a série no VictoriaMetrics).
func outageAndRestart(t *testing.T, sig, bin, cfgPath, dataDir, instance, acceptedID, secret string) string {
	t.Helper()
	signal(t, sig, "ready")
	await(t, sig, "down", 120*time.Second)

	now := time.Now()
	batch, err := payload.NewTelemetryBatch(now, "0.0.0-e2e", []payload.TelemetryItem{{
		InstanceRef: instance,
		Collector:   "postgresql.sessions",
		CollectedAt: now,
		Metrics: []payload.TelemetrySample{{
			Name: "db_active_sessions", Type: "gauge", Value: 3, Unit: "sessions",
			Labels: map[string]string{"database": "go-e2e-queda"},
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

	var logs syncBuf
	run := exec.Command(bin, "-config", cfgPath)
	run.Stdout, run.Stderr = &logs, &logs
	if err := run.Start(); err != nil {
		t.Fatal(err)
	}
	// Com a api fora, o envio falha e o lote fica no buffer.
	if !waitLine(&logs, 90*time.Second, "envio falhou", batch.ID) {
		stopAgent(t, run, &logs)
		t.Fatalf("com a api fora, o agente não registrou a falha de envio\n--- log completo do agente ---\n%s--- fim do log ---", logs.String())
	}
	signal(t, sig, "retrying")
	// O vm-test sobe a api; o agente entrega sozinho, depois do backoff e do circuito.
	ok := waitLine(&logs, 240*time.Second, "telemetria aceita", batch.ID)
	stopAgent(t, run, &logs)
	out := logs.String()
	if !ok {
		t.Fatalf("o lote gravado durante a queda não chegou depois da volta da api\n--- log completo do agente ---\n%s--- fim do log ---", out)
	}
	if n := countLines(out, "telemetria aceita", batch.ID, `"duplicate":false`); n != 1 {
		t.Fatalf("lote da queda gravado %d vezes na plataforma\n%s", n, out)
	}
	if strings.Contains(out, acceptedID) {
		t.Fatalf("o lote aceito antes do restart foi reenviado\n%s", out)
	}
	if strings.Contains(out, secret) {
		t.Fatal("segredo apareceu no log do agente")
	}
	store, err = buffer.Open(dataDir, buffer.Options{MaxBytes: 64 << 20, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := store.Stats(context.Background())
	_ = store.Close()
	if st.Items != 0 {
		t.Fatalf("buffer ainda com %d lotes depois da volta da api", st.Items)
	}
	t.Logf("queda da plataforma: lote %s entregue depois da volta da api", batch.ID)
	return batch.ID
}

// signal cria o arquivo name em dir (aviso para o vm-test).
func signal(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

// await espera o vm-test criar o arquivo name em dir.
func await(t *testing.T, dir, name string, d time.Duration) {
	t.Helper()
	for deadline := time.Now().Add(d); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return
		}
	}
	t.Fatalf("o vm-test não criou %q em %s", name, d)
}

// waitLine espera até d por uma linha do log com todos os trechos.
func waitLine(logs *syncBuf, d time.Duration, subs ...string) bool {
	for deadline := time.Now().Add(d); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		if countLines(logs.String(), subs...) > 0 {
			return true
		}
	}
	return false
}

// countLines conta as linhas de s que têm todos os trechos.
func countLines(s string, subs ...string) int {
	n := 0
	for _, line := range strings.Split(s, "\n") {
		if containsAll(line, subs) {
			n++
		}
	}
	return n
}

// stopAgent manda SIGTERM e espera a saída limpa (mata depois de 30 s).
func stopAgent(t *testing.T, run *exec.Cmd, logs *syncBuf) {
	t.Helper()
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
}
