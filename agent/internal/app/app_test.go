package app

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/config"
	"advisor/agent/internal/identity"
	"advisor/agent/internal/logging"
)

// testIdentity usa a credencial dos vetores do contrato (não é segredo real).
func testIdentity() identity.Identity {
	return identity.Identity{
		AgentID: "0193f6c2-7a1b-7c3d-8e4f-0123456789ab",
		Secret:  logging.NewSecret("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"),
	}
}

func testConfig(t *testing.T, url string) config.Config {
	t.Helper()
	cfg := config.Default()
	cfg.PlatformURL = url
	cfg.DataDir = t.TempDir()
	cfg.ShutdownTimeout = config.Duration(time.Second)
	cfg.Transport.FlushInterval = config.Duration(time.Second)
	cfg.Transport.RequestTimeout = config.Duration(10 * time.Second)
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	return cfg
}

// syncBuffer protege o log escrito por várias goroutines.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func item(id string) buffer.Item {
	return buffer.Item{ID: id, Kind: "telemetry", ContentType: "application/json", Body: []byte(`{"x":1}`)}
}

// verifySignature confere a assinatura como o Agent Gateway faria.
func verifySignature(r *http.Request, body []byte) bool {
	id := testIdentity()
	canon := identity.Canonical(r.Method, r.URL.RequestURI(), r.Header.Get(identity.TimestampHeader),
		r.Header.Get(identity.NonceHeader), identity.BodySHA256Hex(body))
	sig, err := identity.Signature(id.Secret.Reveal(), canon)
	return err == nil && r.Header.Get("Authorization") == "Agent "+id.AgentID+"."+sig
}

func TestRunDeliversBufferedDataAndStopsGracefully(t *testing.T) {
	var got, heartbeats, configs, badSig atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !verifySignature(r, body) {
			badSig.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agent/v1/telemetry":
			got.Add(1)
			w.WriteHeader(http.StatusAccepted)
			_, _ = fmt.Fprintf(w, `{"schemaVersion":1,"batchId":%q,"duplicate":false,"samples":1,"droppedSamples":0}`,
				r.Header.Get("Idempotency-Key"))
		case "/agent/v1/heartbeat":
			heartbeats.Add(1)
			_, _ = fmt.Fprintf(w, `{"schemaVersion":1,"serverTime":%q,"configVersion":"9f86d081884c7d65","heartbeatIntervalSeconds":15}`,
				time.Now().UTC().Format(time.RFC3339))
		case "/agent/v1/config":
			configs.Add(1)
			_, _ = io.WriteString(w, `{"schemaVersion":1,"configVersion":"9f86d081884c7d65","agentId":"0193f6c2-7a1b-7c3d-8e4f-0123456789ab","heartbeatIntervalSeconds":15,"collection":{"minIntervalSeconds":15,"maxIntervalSeconds":3600},"telemetry":{"maxBodyBytes":1048576,"maxItemsPerBatch":500,"maxSamplesPerBatch":5000},"instances":[]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfg := testConfig(t, srv.URL)
	var logs syncBuffer
	a, err := New(cfg, logging.New(&logs, slog.LevelDebug, "test"), "0.0.0-test", "host-teste", testIdentity())
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b", "c"} {
		if _, err := a.Store().Enqueue(context.Background(), item(id)); err != nil {
			t.Fatal(err)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()

	// A primeira execução do heartbeat sai em até 10 % do intervalo padrão (30 s).
	deadline := time.Now().Add(10 * time.Second)
	for (got.Load() < 3 || a.Session().Config() == nil) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run não terminou após o cancelamento")
	}
	if got.Load() != 3 {
		t.Fatalf("plataforma recebeu %d lotes, esperado 3", got.Load())
	}
	if badSig.Load() != 0 {
		t.Fatalf("%d requests com assinatura inválida", badSig.Load())
	}
	if heartbeats.Load() < 1 || configs.Load() != 1 {
		t.Fatalf("heartbeats=%d configs=%d", heartbeats.Load(), configs.Load())
	}
	if a.Session().HeartbeatInterval() != 15*time.Second {
		t.Fatalf("intervalo da plataforma não aplicado: %s", a.Session().HeartbeatInterval())
	}
	// Reabre o buffer: os lotes entregues não voltam depois do restart.
	s, err := buffer.Open(cfg.DataDir, buffer.Options{MaxBytes: cfg.Buffer.MaxBytes, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	st, _ := s.Stats(context.Background())
	if st.Items != 0 {
		t.Fatalf("buffer deveria estar vazio: %+v", st)
	}
	out := logs.String()
	for _, want := range []string{"agente iniciado", "config remota recebida", "telemetria aceita", "parando o agente", "agente parado"} {
		if !strings.Contains(out, want) {
			t.Errorf("log sem %q", want)
		}
	}
	if strings.Contains(out, testIdentity().Secret.Reveal()) {
		t.Error("segredo do agente apareceu no log")
	}
}

func TestShutdownDeadlineKeepsInFlightBatch(t *testing.T) {
	release := make(chan struct{})
	var started atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started.Store(true)
		select { // plataforma travada
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)

	cfg := testConfig(t, srv.URL)
	a, err := New(cfg, logging.New(io.Discard, slog.LevelInfo, "test"), "0.0.0-test", "host-teste", testIdentity())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Store().Enqueue(context.Background(), item("preso")); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for !started.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !started.Load() {
		t.Fatal("envio não começou")
	}
	t0 := time.Now()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run não respeitou o prazo de parada")
	}
	if d := time.Since(t0); d < 900*time.Millisecond || d > 4*time.Second {
		t.Fatalf("parada levou %s; esperado ~1 s (shutdownTimeout)", d)
	}
	s, err := buffer.Open(cfg.DataDir, buffer.Options{MaxBytes: cfg.Buffer.MaxBytes, MaxAge: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	st, _ := s.Stats(context.Background())
	if st.Items != 1 {
		t.Fatalf("lote interrompido deveria continuar no buffer: %+v", st)
	}
}
