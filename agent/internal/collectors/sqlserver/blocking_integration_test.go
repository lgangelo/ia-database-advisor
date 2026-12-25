//go:build integration

package sqlserver_test

// Quem causa o bloqueio (T-123) contra o contêiner oficial, no banco de teste do "cliente".

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/url"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	mssql "github.com/microsoft/go-mssqldb"

	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/payload"
)

func TestIntegrationBlocking(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	// Uma conexão dedicada por "cliente": a transação fica presa nela.
	client := func(app string) *sql.Conn {
		t.Helper()
		q := url.Values{"database": {env(t, "ADVISOR_MSSQL_QS_DB")}, "app name": {app}, "encrypt": {"true"}, "TrustServerCertificate": {"true"}}
		u := url.URL{Scheme: "sqlserver", Host: env(t, "ADVISOR_MSSQL_HOST") + ":" + env(t, "ADVISOR_MSSQL_PORT"),
			User: url.UserPassword("sa", env(t, "ADVISOR_MSSQL_SA_PASSWORD")), RawQuery: q.Encode()}
		cn, err := mssql.NewConnector(u.String())
		if err != nil {
			t.Fatal("parâmetros de conexão inválidos")
		}
		pool := sql.OpenDB(cn)
		t.Cleanup(func() { _ = pool.Close() })
		c, err := pool.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	exec := func(c *sql.Conn, q string) {
		t.Helper()
		if _, err := c.ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	holder := client("fechamento mensal")
	exec(holder, "DROP TABLE IF EXISTS dbo.lab_lock; CREATE TABLE dbo.lab_lock (id int); INSERT dbo.lab_lock VALUES (1)")
	exec(holder, "BEGIN TRANSACTION; UPDATE dbo.lab_lock WITH (TABLOCKX) SET id = 2")
	var spid int
	if err := holder.QueryRowContext(ctx, "SELECT @@SPID").Scan(&spid); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 4 {
		w := client("espera")
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = w.ExecContext(ctx, "UPDATE dbo.lab_lock SET id = id + 1")
		}()
	}
	admin := client("admin")
	for n := 0; n != 4; time.Sleep(100 * time.Millisecond) {
		if err := admin.QueryRowContext(ctx, "SELECT COUNT(*) FROM sys.dm_exec_requests WHERE blocking_session_id > 0").Scan(&n); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(time.Second)

	mon, err := sqlserver.Open(target(t, env(t, "ADVISOR_MSSQL_USER"), "ADVISOR_MSSQL_PASSWORD"))
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	c, err := sqlserver.New(sqlserver.Options{InstanceRef: ref, Querier: mon, Blocking: func() bool { return true },
		Log: slog.New(slog.NewTextHandler(os.Stderr, nil))})
	if err != nil {
		t.Fatal(err)
	}
	var s sink
	if err := c.Tasks(&s, "0.0.0-vm", 15*time.Second, nil)[0].Run(ctx); err != nil {
		t.Fatal(err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(s.items[0].Body))
	if err != nil {
		t.Fatal(err)
	}
	var b payload.TelemetryBatch
	if err := json.NewDecoder(zr).Decode(&b); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(b.Blocking)
	t.Logf("foto: %s", raw)
	if len(b.Blocking) != 1 || len(b.Blocking[0].Sessions) != 1 {
		t.Fatalf("esperada uma origem do bloqueio: %s", raw)
	}
	h := b.Blocking[0].Sessions[0]
	if h.SessionID == nil || *h.SessionID != strconv.Itoa(spid) || h.User == nil || *h.User != "sa" ||
		h.Program == nil || *h.Program != "fechamento mensal" || h.IdleInTransaction == nil || !*h.IdleInTransaction ||
		h.TransactionOpenMs == nil || *h.TransactionOpenMs < 1000 || *h.TransactionOpenMs > 90_000 || h.BlockedCount != 4 {
		t.Errorf("sessão que segura (%d): %s", spid, raw)
	}
	exec(holder, "ROLLBACK TRANSACTION")
	wg.Wait()
	exec(holder, "DROP TABLE dbo.lab_lock")
}
