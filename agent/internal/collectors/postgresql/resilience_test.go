package postgresql_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/postgresql/postgresqltest"
)

// flakyDB é a instância que cai e volta: fora do ar, toda consulta falha como conexão recusada.
type flakyDB struct {
	postgresql.Querier
	mu   sync.Mutex
	down bool
}

func (f *flakyDB) set(down bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.down = down
}

func (f *flakyDB) Query(ctx context.Context, database, query string) ([]postgresql.Row, error) {
	f.mu.Lock()
	down := f.down
	f.mu.Unlock()
	if down {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	}
	return f.Querier.Query(ctx, database, query)
}

func instanceStatus(t *testing.T, c *postgresql.Collector) postgresql.Status {
	t.Helper()
	for _, s := range c.Statuses() {
		if s.Collector == postgresql.CollectorInstance {
			return s
		}
	}
	t.Fatal("sem estado do coletor postgresql.instance")
	return postgresql.Status{}
}

// Banco caído (E09-17): o coletor marca erro, continua mandando db_up = 0 e db_collector_up = 0
// (o que a DB-001 e a DB-010 leem na plataforma) e volta sozinho quando o banco volta.
func TestDatabaseOutageAndRecovery(t *testing.T) {
	r, err := postgresqltest.Load("testdata/postgresql17_ok.json")
	if err != nil {
		t.Fatal(err)
	}
	inst := &flakyDB{Querier: r}
	var logs bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	c, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: inst, Log: log, Now: func() time.Time { return t0 }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	if items := c.CollectFast(ctx); len(items) != 5 || find(t, items, postgresql.CollectorInstance, "db_up", nil) != 1 {
		t.Fatalf("antes da queda: %d itens", len(items))
	}

	// Banco fora: três ciclos seguidos.
	inst.set(true)
	for cycle := range 3 {
		items := c.CollectFast(ctx)
		assertCatalog(t, items)
		if len(items) != 1 ||
			find(t, items, postgresql.CollectorInstance, "db_up", nil) != 0 ||
			find(t, items, postgresql.CollectorInstance, "db_collector_up", nil) != 0 {
			t.Fatalf("ciclo %d com o banco fora: esperado só postgresql.instance com db_up = 0 e db_collector_up = 0; veio %+v", cycle, items)
		}
		st := instanceStatus(t, c)
		if st.State != postgresql.StateError || st.ErrorCode != postgresql.CodeConnection {
			t.Fatalf("ciclo %d: estado %+v", cycle, st)
		}
		if len(c.CollectSlow(ctx)) != 0 {
			t.Fatalf("ciclo %d: coleta lenta com o banco fora", cycle)
		}
	}
	for _, h := range c.HeartbeatStatuses() {
		if h.ID == postgresql.CollectorInstance && (h.LastError == nil || h.LastError.Code != postgresql.CodeConnection) {
			t.Fatalf("heartbeat sem o erro de conexão: %+v", h)
		}
	}
	// A tarefa do agendador continua gravando o lote (com db_up = 0) e não devolve erro: a
	// queda do banco é dado, não falha do agente.
	var s sink
	if err := c.Tasks(&s, "1.0.0", 15*time.Second, nil)[0].Run(ctx); err != nil || len(s.items) != 1 {
		t.Fatalf("tarefa rápida com o banco fora: err=%v, lotes=%d", err, len(s.items))
	}

	// O banco volta: a coleta seguinte já sai completa, sem intervenção.
	inst.set(false)
	items := c.CollectFast(ctx)
	assertCatalog(t, items)
	if len(items) != 5 ||
		find(t, items, postgresql.CollectorInstance, "db_up", nil) != 1 ||
		find(t, items, postgresql.CollectorInstance, "db_collector_up", nil) != 1 ||
		find(t, items, "postgresql.sessions", "db_active_sessions", db("advisor_dev")) != 3 {
		t.Fatalf("depois da volta: %d itens", len(items))
	}
	st := instanceStatus(t, c)
	if st.State != postgresql.StateOK || st.ErrorCode != "" || st.LastSuccessAt.IsZero() {
		t.Fatalf("estado depois da volta: %+v", st)
	}
	for _, h := range c.HeartbeatStatuses() {
		if h.LastError != nil {
			t.Fatalf("%s: erro antigo ainda no heartbeat: %+v", h.ID, h.LastError)
		}
	}
	if c.Capabilities() == nil || len(c.CollectSlow(ctx)) == 0 {
		t.Fatal("coleta lenta não voltou com o banco")
	}
	if n := strings.Count(logs.String(), "instância PostgreSQL conectada"); n != 2 {
		t.Fatalf("log de conexão %d vez(es); esperado na 1ª conexão e na reconexão", n)
	}
	if !strings.Contains(logs.String(), postgresql.CodeConnection) {
		t.Fatal("a queda não foi registrada no log")
	}
}
