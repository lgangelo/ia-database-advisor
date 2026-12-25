//go:build blocking

package postgresql_test

// Quem causa o bloqueio (T-123) contra um PostgreSQL de verdade. Cria tabela, papel e bloqueios:
// roda SÓ no contêiner isolado da etapa postgresql_blocking do scripts/vm-test.sh, nunca no
// PostgreSQL da VM (por isso a tag própria, fora de "integration").
//
//	ADVISOR_PG_ADMIN_PASSWORD   postgres, o "cliente" que cria o cenário
//	ADVISOR_PG_PASSWORD         advisor_monitor, criado pelo script de GRANT

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/payload"
)

func clientConn(t *testing.T, ctx context.Context, user, app string) *pgx.Conn {
	t.Helper()
	cfg, err := pgx.ParseConfig("host=127.0.0.1 port=5432 dbname=postgres sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	cfg.User, cfg.Password = user, os.Getenv("ADVISOR_PG_ADMIN_PASSWORD")
	cfg.RuntimeParams["application_name"] = app
	c, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func execSQL(t *testing.T, ctx context.Context, c *pgx.Conn, sql string) {
	t.Helper()
	if _, err := c.Exec(ctx, sql, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func TestBlockingRealPostgreSQL(t *testing.T) {
	if os.Getenv("ADVISOR_PG_PASSWORD") == "" || os.Getenv("ADVISOR_PG_ADMIN_PASSWORD") == "" {
		t.Fatal("rode pela etapa postgresql_blocking do scripts/vm-test.sh")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	admin := clientConn(t, ctx, "postgres", "admin")
	defer admin.Close(context.Background())
	execSQL(t, ctx, admin, "CREATE TABLE lab_lock (id int)")
	execSQL(t, ctx, admin, "CREATE ROLE app_vendas LOGIN PASSWORD '"+os.Getenv("ADVISOR_PG_ADMIN_PASSWORD")+"'")
	execSQL(t, ctx, admin, "GRANT ALL ON lab_lock TO app_vendas")

	mon, err := postgresql.Open(postgresql.Target{Host: "127.0.0.1", Port: 5432, Database: "postgres",
		User: "advisor_monitor", Password: logging.NewSecret(os.Getenv("ADVISOR_PG_PASSWORD")), SSLMode: "disable"})
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	var logs bytes.Buffer
	c, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: mon, Blocking: func() bool { return true },
		Log: slog.New(slog.NewTextHandler(&logs, nil))})
	if err != nil {
		t.Fatal(err)
	}
	collect := func() payload.TelemetryBatch {
		t.Helper()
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
		return b
	}
	// four abre 4 sessões que esperam a tabela e só volta quando as 4 estão paradas.
	four := func() (wait func()) {
		t.Helper()
		var wg sync.WaitGroup
		for range 4 {
			w := clientConn(t, ctx, "postgres", "espera")
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer w.Close(context.Background())
				_, _ = w.Exec(ctx, "SELECT count(*) FROM lab_lock")
			}()
		}
		for n := 0; n != 4; time.Sleep(100 * time.Millisecond) {
			if err := admin.QueryRow(ctx, "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'").Scan(&n); err != nil {
				t.Fatal(err)
			}
		}
		return wg.Wait
	}

	if b := collect(); b.Blocking != nil {
		t.Fatalf("sem bloqueio não há foto: %+v", b.Blocking)
	}

	// 1. Sessão ociosa com a transação aberta segura 4.
	holder := clientConn(t, ctx, "app_vendas", "fechamento mensal")
	defer holder.Close(context.Background())
	execSQL(t, ctx, holder, "BEGIN")
	execSQL(t, ctx, holder, "LOCK TABLE lab_lock IN ACCESS EXCLUSIVE MODE")
	var pid string
	if err := holder.QueryRow(ctx, "SELECT pg_backend_pid()::text").Scan(&pid); err != nil {
		t.Fatal(err)
	}
	wait := four()
	time.Sleep(time.Second)
	b := collect()
	if v := find(t, b.Items, "postgresql.locks", "db_blocked_sessions", db("postgres")); v != 4 {
		t.Errorf("sessões bloqueadas: %v", v)
	}
	if len(b.Blocking) != 1 || len(b.Blocking[0].Sessions) != 1 {
		t.Fatalf("foto: %+v (log: %s)", b.Blocking, logs.String())
	}
	raw, _ := json.Marshal(b.Blocking)
	t.Logf("foto: %s", raw)
	s := b.Blocking[0].Sessions[0]
	if s.SessionID == nil || *s.SessionID != pid || s.User == nil || *s.User != "app_vendas" ||
		s.Program == nil || *s.Program != "fechamento mensal" || s.IdleInTransaction == nil || !*s.IdleInTransaction ||
		s.TransactionOpenMs == nil || *s.TransactionOpenMs < 1000 || *s.TransactionOpenMs > 90_000 || s.BlockedCount != 4 {
		t.Errorf("sessão que segura (pid %s): %s", pid, raw)
	}
	if strings.Contains(string(raw), "lab_lock") || strings.Contains(string(raw), "127.0.0.1") {
		t.Error("a foto não pode levar consulta nem endereço")
	}
	if strings.Contains(logs.String(), "app_vendas") || strings.Contains(logs.String(), "fechamento") {
		t.Error("usuário e programa não podem ir para o log")
	}
	execSQL(t, ctx, holder, "COMMIT")
	wait()

	// 2. Transação preparada: segura as mesmas 4 sem sessão nenhuma (pid 0).
	execSQL(t, ctx, holder, "BEGIN")
	execSQL(t, ctx, holder, "LOCK TABLE lab_lock IN ACCESS EXCLUSIVE MODE")
	execSQL(t, ctx, holder, "PREPARE TRANSACTION 'orfa'")
	wait = four()
	b = collect()
	if len(b.Blocking) != 1 || len(b.Blocking[0].Sessions) != 1 || b.Blocking[0].Sessions[0].SessionID != nil ||
		b.Blocking[0].Sessions[0].User != nil || b.Blocking[0].Sessions[0].BlockedCount != 4 {
		raw, _ := json.Marshal(b.Blocking)
		t.Errorf("transação preparada: %s", raw)
	}
	execSQL(t, ctx, admin, "ROLLBACK PREPARED 'orfa'")
	wait()

	if b := collect(); b.Blocking != nil {
		t.Errorf("bloqueio desfeito não deixa foto nova: %+v", b.Blocking)
	}
}
