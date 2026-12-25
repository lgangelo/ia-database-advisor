package sqlserver_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/collectors/sqlserver/sqlservertest"
	"advisor/agent/internal/payload"
)

// blockingQuerier troca só os resultados de locks e de blocking; o resto vem do gravado.
type blockingQuerier struct {
	*sqlservertest.Replay
	scripts map[string]sqlserver.Script
	rows    []sqlserver.Row
	err     error
	blocked float64
	calls   int
}

func (q *blockingQuerier) Query(ctx context.Context, database, query string) ([]sqlserver.Row, error) {
	switch query {
	case q.scripts["sqlserver.locks"].Text:
		return []sqlserver.Row{{"database_name": "erp", "blocked_sessions": q.blocked}}, nil
	case q.scripts[sqlserver.CollectorBlocking].Text:
		q.calls++
		return q.rows, q.err
	}
	return q.Replay.Query(ctx, database, query)
}

// runBlocking roda um ciclo rápido e devolve o lote que foi para o buffer.
func runBlocking(t *testing.T, q *blockingQuerier, on func() bool) (payload.TelemetryBatch, string) {
	t.Helper()
	r, err := sqlservertest.Load("testdata/sqlserver2019_ok.json")
	if err != nil {
		t.Fatal(err)
	}
	q.Replay = r
	if q.scripts, err = sqlserver.LoadScripts(); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	c, err := sqlserver.New(sqlserver.Options{InstanceRef: ref, Querier: q, Blocking: on,
		Log: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))})
	if err != nil {
		t.Fatal(err)
	}
	var s sink
	if err := c.Tasks(&s, "1.0.0", 15*time.Second, nil)[0].Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(s.items) != 1 {
		t.Fatalf("lotes: %d", len(s.items))
	}
	for _, st := range c.Statuses() {
		if st.Collector == sqlserver.CollectorBlocking {
			t.Error("quem bloqueia não é coletor do heartbeat")
		}
	}
	var b payload.TelemetryBatch
	zr, err := gzip.NewReader(bytes.NewReader(s.items[0].Body))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewDecoder(zr).Decode(&b); err != nil {
		t.Fatal(err)
	}
	if find(t, b.Items, "sqlserver.locks", "db_collector_up", nil) != 1 {
		t.Error("a coleta de locks não pode depender de quem bloqueia")
	}
	return b, logs.String()
}

func enabled() bool { return true }

func TestBlockingSnapshot(t *testing.T) {
	q := &blockingQuerier{blocked: 4, rows: []sqlserver.Row{
		{"waiter": int64(61), "blocker": int64(55), "login_name": "app_vendas", "program_name": "Fechamento\x00", "transaction_open_ms": int64(540000), "idle_in_transaction": int64(1)},
		{"waiter": int64(62), "blocker": int64(61), "login_name": "outro", "program_name": "espera", "transaction_open_ms": int64(10), "idle_in_transaction": int64(0)},
		{"waiter": int64(63), "blocker": int64(62), "login_name": "outro", "program_name": "espera", "transaction_open_ms": int64(10), "idle_in_transaction": int64(0)},
		{"waiter": int64(70), "blocker": int64(-2), "login_name": nil, "program_name": nil, "transaction_open_ms": nil, "idle_in_transaction": nil},
	}}
	b, logs := runBlocking(t, q, enabled)
	if len(b.Blocking) != 1 || b.Blocking[0].InstanceRef != ref {
		t.Fatalf("foto: %+v", b.Blocking)
	}
	got, _ := json.Marshal(b.Blocking[0].Sessions)
	want := `[{"sessionId":"55","user":"app_vendas","program":"Fechamento","transactionOpenMs":540000,"idleInTransaction":true,"blockedCount":3},{"sessionId":null,"user":null,"program":null,"transactionOpenMs":null,"idleInTransaction":null,"blockedCount":1}]`
	if string(got) != want {
		t.Errorf("sessões:\n%s\nesperado:\n%s", got, want)
	}
	if strings.Contains(logs, "Fechamento") || strings.Contains(logs, "app_vendas") {
		t.Error("programa e usuário do cliente não podem ir para o log")
	}
}

func TestBlockingOnlyWhenAskedAndBlocked(t *testing.T) {
	for name, c := range map[string]struct {
		on      func() bool
		blocked float64
	}{
		"sem a opção":  {nil, 4},
		"desligado":    {func() bool { return false }, 4},
		"sem bloqueio": {enabled, 0},
	} {
		q := &blockingQuerier{blocked: c.blocked}
		b, _ := runBlocking(t, q, c.on)
		if q.calls != 0 || b.Blocking != nil {
			t.Errorf("%s: %d consultas, foto %+v", name, q.calls, b.Blocking)
		}
	}
}

func TestBlockingFailureKeepsMetrics(t *testing.T) {
	for name, q := range map[string]*blockingQuerier{
		"erro do banco":      {blocked: 4, err: errors.New("falhou")},
		"resultado estranho": {blocked: 4, rows: []sqlserver.Row{{"x": 1.0}}},
		"já passou":          {blocked: 4},
	} {
		b, logs := runBlocking(t, q, enabled)
		if q.calls != 1 || b.Blocking != nil || len(b.Items) < 4 {
			t.Errorf("%s: %d consultas, %d itens, foto %+v", name, q.calls, len(b.Items), b.Blocking)
		}
		if warned := strings.Contains(logs, "quem causa o bloqueio"); warned != (name != "já passou") {
			t.Errorf("%s: aviso no log = %v", name, warned)
		}
	}
}
