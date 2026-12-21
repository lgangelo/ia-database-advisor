package app

import (
	"bytes"
	"context"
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
	"advisor/agent/internal/logging"
)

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

func TestRunDeliversBufferedDataAndStopsGracefully(t *testing.T) {
	var got atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/agent/v1/telemetry" {
			got.Add(1)
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	cfg := testConfig(t, srv.URL)
	var logs syncBuffer
	a, err := New(cfg, logging.New(&logs, slog.LevelDebug, "test"), "test", nil)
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

	deadline := time.Now().Add(5 * time.Second)
	for got.Load() < 3 && time.Now().Before(deadline) {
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
	for _, want := range []string{"agente iniciado", "parando o agente", "agente parado"} {
		if !strings.Contains(out, want) {
			t.Errorf("log sem %q", want)
		}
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
	a, err := New(cfg, logging.New(io.Discard, slog.LevelInfo, "test"), "test", nil)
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
