package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/transport"
)

const configBody = `{"schemaVersion":1,"configVersion":"9f86d081884c7d65","agentId":"0193f6c2-7a1b-7c3d-8e4f-0123456789ab","heartbeatIntervalSeconds":20,"collection":{"minIntervalSeconds":15,"maxIntervalSeconds":3600},"telemetry":{"maxBodyBytes":1048576,"maxItemsPerBatch":500,"maxSamplesPerBatch":5000},"instances":[{"instanceRef":"0193f6c2-7a1b-7c3d-8e4f-00000000000a","name":"pg-staging","engine":"postgresql","collectionIntervalSeconds":15}]}`

type fakeGateway struct {
	mu          sync.Mutex
	heartbeats  []map[string]any
	ifNoneMatch []string
	hbStatus    int
	hbBody      string
}

func (g *fakeGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	switch r.URL.Path {
	case PathHeartbeat:
		var m map[string]any
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &m)
		g.heartbeats = append(g.heartbeats, m)
		if g.hbStatus != 0 {
			w.WriteHeader(g.hbStatus)
			_, _ = io.WriteString(w, g.hbBody)
			return
		}
		_, _ = io.WriteString(w, `{"schemaVersion":1,"serverTime":"`+time.Now().UTC().Format(time.RFC3339)+`","configVersion":"9f86d081884c7d65","heartbeatIntervalSeconds":20}`)
	case PathConfig:
		inm := r.Header.Get("If-None-Match")
		g.ifNoneMatch = append(g.ifNoneMatch, inm)
		if inm == `"9f86d081884c7d65"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"9f86d081884c7d65"`)
		_, _ = io.WriteString(w, configBody)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func newSession(t *testing.T, url string, logs io.Writer) *Session {
	t.Helper()
	c, err := transport.NewClient(transport.ClientOptions{BaseURL: url, RequestTimeout: 5 * time.Second, Version: "1.0.0"})
	if err != nil {
		t.Fatal(err)
	}
	return &Session{
		Client:   c,
		Breaker:  transport.NewBreaker(3, time.Minute, nil),
		Log:      logging.New(logs, slog.LevelDebug, "1.0.0"),
		Version:  "1.0.0",
		Hostname: "db01",
		Started:  time.Now().Add(-time.Minute),
		Buffer: func(context.Context) (buffer.Stats, error) {
			return buffer.Stats{Bytes: 10, Dropped: map[string]int64{buffer.DropCapacity: 4}}, nil
		},
	}
}

func TestHeartbeatFetchesConfigOnce(t *testing.T) {
	g := &fakeGateway{}
	srv := httptest.NewServer(g)
	defer srv.Close()
	var logs bytes.Buffer
	s := newSession(t, srv.URL, &logs)
	ctx := context.Background()

	for i := 0; i < 2; i++ {
		if err := s.Heartbeat(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if s.Config() == nil || len(s.Config().Instances) != 1 {
		t.Fatalf("config não guardada: %+v", s.Config())
	}
	if s.HeartbeatInterval() != 20*time.Second {
		t.Fatalf("intervalo %s", s.HeartbeatInterval())
	}
	// Config buscada só quando a versão muda; depois vale o If-None-Match.
	if len(g.ifNoneMatch) != 1 || g.ifNoneMatch[0] != "" {
		t.Fatalf("buscas de config: %q", g.ifNoneMatch)
	}
	if err := s.FetchConfig(ctx); err != nil || g.ifNoneMatch[1] != `"9f86d081884c7d65"` {
		t.Fatalf("If-None-Match: %v %q", err, g.ifNoneMatch)
	}

	first, second := g.heartbeats[0], g.heartbeats[1]
	if first["configVersion"] != nil || second["configVersion"] != "9f86d081884c7d65" {
		t.Fatalf("configVersion: %v / %v", first["configVersion"], second["configVersion"])
	}
	buf := first["buffer"].(map[string]any)
	// droppedBatches conta desde o início do processo: os 4 anteriores não entram.
	if buf["droppedBatches"] != float64(0) || buf["oldestAt"] != nil || buf["bytes"] != float64(10) {
		t.Fatalf("buffer: %v", buf)
	}
	if cs, ok := first["collectors"].([]any); !ok || len(cs) != 0 {
		t.Fatalf("collectors deve ser lista vazia: %v", first["collectors"])
	}
	if first["hostname"] != "db01" || first["uptimeSeconds"].(float64) < 59 {
		t.Fatalf("heartbeat: %v", first)
	}
	if !strings.Contains(logs.String(), "advisor-agent db add") {
		t.Error("deveria avisar que não há coletores para as instâncias configuradas")
	}
}

func TestHeartbeatCarriesCollectorStatus(t *testing.T) {
	g := &fakeGateway{}
	srv := httptest.NewServer(g)
	defer srv.Close()
	var logs bytes.Buffer
	s := newSession(t, srv.URL, &logs)
	ref := "0193f6c2-7a1b-7c3d-8e4f-00000000000a"
	ok := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	s.AddCollectorStatus(func() []payload.CollectorStatus {
		return []payload.CollectorStatus{
			{ID: "sqlserver.sessions", InstanceRef: &ref, State: "ok", LastSuccessAt: &ok},
			{ID: "sqlserver.query_store", InstanceRef: &ref, State: "error", LastError: &payload.AgentError{Code: "PERMISSION_DENIED", Message: "sem acesso"}},
		}
	})
	if err := s.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	cs, _ := g.heartbeats[0]["collectors"].([]any)
	if len(cs) != 2 {
		t.Fatalf("collectors: %v", g.heartbeats[0]["collectors"])
	}
	first := cs[0].(map[string]any)
	second := cs[1].(map[string]any)
	if first["id"] != "sqlserver.sessions" || first["lastSuccessAt"] != "2026-12-21T10:00:00Z" || first["lastError"] != nil || first["instanceRef"] != ref {
		t.Errorf("primeiro: %v", first)
	}
	if e, _ := second["lastError"].(map[string]any); e["code"] != "PERMISSION_DENIED" || second["lastSuccessAt"] != nil {
		t.Errorf("segundo: %v", second)
	}
	if strings.Contains(logs.String(), "advisor-agent db add") {
		t.Error("com coletores registrados não deveria avisar")
	}
}

func TestHeartbeatRevokedTripsBreaker(t *testing.T) {
	g := &fakeGateway{hbStatus: http.StatusUnauthorized, hbBody: `{"status":401,"code":"AGENT_REVOKED","title":"x","type":"about:blank","requestId":"r"}`}
	srv := httptest.NewServer(g)
	defer srv.Close()
	var logs bytes.Buffer
	s := newSession(t, srv.URL, &logs)
	if err := s.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if s.Breaker.State() != transport.Open {
		t.Fatal("revogação deve abrir o circuito")
	}
	if !strings.Contains(logs.String(), "revogado") || !strings.Contains(logs.String(), "AGENT_REVOKED") {
		t.Fatalf("log: %s", logs.String())
	}
	// Com o circuito aberto, o próximo heartbeat nem sai.
	_ = s.Heartbeat(context.Background())
	if len(g.heartbeats) != 1 {
		t.Fatalf("heartbeats enviados: %d", len(g.heartbeats))
	}
}

func TestTelemetryDeliveredLogsDroppedSamples(t *testing.T) {
	var logs bytes.Buffer
	f := TelemetryDelivered(logging.New(&logs, slog.LevelInfo, "1.0.0"))
	f(buffer.Item{ID: "b1", Kind: "telemetry"}, transport.Result{Status: 202,
		Body: []byte(`{"schemaVersion":1,"batchId":"b1","duplicate":true,"samples":3,"droppedSamples":2}`)})
	out := logs.String()
	if !strings.Contains(out, `"dropped_samples":2`) || !strings.Contains(out, `"duplicate":true`) ||
		!strings.Contains(out, "limite de séries") {
		t.Fatalf("log: %s", out)
	}
}

func TestEnroll(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		agent := req["agent"].(map[string]any)
		if r.URL.Path != PathEnroll || r.Header.Get("Authorization") != "" || agent["hostname"] != "db01" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if req["enrollmentToken"] == "aet_usado" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"schemaVersion":1,"agentId":"0193f6c2-7a1b-7c3d-8e4f-0123456789ab","credential":{"type":"secret","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"},"heartbeatIntervalSeconds":30}`)
	}))
	defer srv.Close()
	c, _ := transport.NewClient(transport.ClientOptions{BaseURL: srv.URL, RequestTimeout: 5 * time.Second, Version: "1.0.0"})
	id, iv, err := Enroll(context.Background(), c, "aet_bom", "1.0.0", Machine{Hostname: "db01"}, time.Now())
	if err != nil || id.AgentID != "0193f6c2-7a1b-7c3d-8e4f-0123456789ab" || iv != 30*time.Second {
		t.Fatalf("%v %+v %s", err, id, iv)
	}
	if _, _, err := Enroll(context.Background(), c, "aet_usado", "1.0.0", Machine{Hostname: "db01"}, time.Now()); err != ErrEnrollmentRejected {
		t.Fatalf("token usado: %v", err)
	}
}

func TestHeartbeatCarriesQueryTextConsents(t *testing.T) {
	g := &fakeGateway{}
	srv := httptest.NewServer(g)
	defer srv.Close()
	s := newSession(t, srv.URL, io.Discard)
	list := []payload.QueryTextConsent{}
	s.QueryTextConsents = func() []payload.QueryTextConsent { return list }
	send := func() map[string]any {
		t.Helper()
		if err := s.Heartbeat(context.Background()); err != nil {
			t.Fatal(err)
		}
		return g.heartbeats[len(g.heartbeats)-1]
	}
	if got, ok := send()["queryTextConsents"].([]any); !ok || len(got) != 0 {
		t.Errorf("nenhum banco ligado: lista vazia, não ausente (%v)", got)
	}
	list = nil // arquivo ilegível agora
	if _, ok := send()["queryTextConsents"]; ok {
		t.Error("sem conseguir ler, o heartbeat não afirma nada")
	}
}
