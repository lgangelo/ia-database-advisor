package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/postgresql/postgresqltest"
	"advisor/agent/internal/credentials"
)

const pgRef = "0193f6c2-7a1b-7c3d-8e4f-00000000000a"

// setupPG troca a conexão PostgreSQL pelos resultados gravados (além do que setupDB faz).
func setupPG(t *testing.T, fixture string) string {
	t.Helper()
	cfg := setupDB(t, "sqlserver2019_ok.json")
	old := connectPG
	connectPG = func(tg postgresql.Target) (postgresql.Querier, func() error, error) {
		if err := tg.Validate(); err != nil {
			return nil, nil, err
		}
		r, err := postgresqltest.Load(filepath.Join("..", "..", "internal", "collectors", "postgresql", "testdata", fixture))
		return r, func() error { return nil }, err
	}
	t.Cleanup(func() { connectPG = old })
	return cfg
}

func pgAddArgs(cfg string) []string {
	return []string{"db", "add", "-config", cfg, "-engine", "postgresql", "-instance-ref", pgRef, "-name", "PG VM",
		"-host", "127.0.0.1", "-database", "advisor_dev", "-user", "advisor_monitor", "-password-stdin", "-interval", "15s"}
}

func TestDBAddPostgreSQL(t *testing.T) {
	cfg := setupPG(t, "postgresql17_ok.json")
	var out, errb bytes.Buffer
	if code := run(pgAddArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"PostgreSQL 17 (17.2), primário", "pg_stat_statements: instalado pelo cliente (schema public",
		"[ok      ] pg_monitor", "[ok      ] postgresql.statements", "[ok      ] postgresql.stat_database", "cadastrado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	if strings.Contains(out.String()+errb.String(), "Senha-De-Teste-123") {
		t.Fatal("a senha apareceu na saída")
	}
	out.Reset()
	if code := run([]string{"db", "list", "-config", cfg}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "127.0.0.1:5432/advisor_dev") {
		t.Fatalf("list: %d %s", code, out.String())
	}
	b, err := os.ReadFile(filepath.Join(filepath.Dir(cfg), "databases.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "Senha-De-Teste-123") || !strings.Contains(string(b), `"database": "advisor_dev"`) {
		t.Errorf("arquivo de credenciais:\n%s", b)
	}
	e, found, err := credentials.Open(filepath.Dir(cfg)).Get(pgRef)
	if err != nil || !found || e.Engine != "postgresql" || e.Password.Reveal() != "Senha-De-Teste-123" {
		t.Fatalf("entrada: %+v %v %v", e, found, err)
	}
	out.Reset()
	if code := run([]string{"db", "test", "-config", cfg, "-instance-ref", pgRef}, &out, &errb); code != exitOK {
		t.Fatalf("test: %d %s", code, out.String())
	}
}

func TestDBAddPostgreSQLMissingPgMonitor(t *testing.T) {
	cfg := setupPG(t, "postgresql15_missing_pg_monitor.json")
	var out, errb bytes.Buffer
	if code := run(pgAddArgs(cfg), &out, &errb); code != exitPermission {
		t.Fatalf("código %d, esperado %d\n%s", code, exitPermission, out.String())
	}
	for _, want := range []string{"[FALTANDO] pg_monitor", `GRANT pg_monitor TO "monitor""teste";`,
		"advisor-agent db grants -engine postgresql -version 15", "Nada foi gravado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
}

func TestDBAddPostgreSQLFailures(t *testing.T) {
	cases := map[string]int{
		"postgresql14_unsupported.json": exitPermission,
		"postgresql_unreachable.json":   exitFailure,
		"postgresql_login_failed.json":  exitFailure,
	}
	for fixture, want := range cases {
		cfg := setupPG(t, fixture)
		var out, errb bytes.Buffer
		if code := run(pgAddArgs(cfg), &out, &errb); code != want {
			t.Errorf("%s: código %d, esperado %d\n%s", fixture, code, want, out.String())
		}
		if fixture == "postgresql_login_failed.json" && !strings.Contains(out.String(), "AUTH_FAILED") {
			t.Errorf("login recusado sem AUTH_FAILED:\n%s", out.String())
		}
	}
}

func TestDBAddPostgreSQLFlagMix(t *testing.T) {
	cfg := setupPG(t, "postgresql17_ok.json")
	var out, errb bytes.Buffer
	args := append(pgAddArgs(cfg), "-trust-server-certificate")
	if code := run(args, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "só do SQL Server") {
		t.Errorf("flag do SQL Server no PostgreSQL: %d %s", code, errb.String())
	}
	errb.Reset()
	args = append(pgAddArgs(cfg), "-sslmode", "talvez")
	if code := run(args, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "sslmode") {
		t.Errorf("sslmode inválido: %d %s", code, errb.String())
	}
}

func TestDBGrantsPostgreSQL(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"db", "grants", "-engine", "postgresql", "-version", "16"}, &out, &errb); code != exitOK ||
		!strings.Contains(out.String(), "-- versao: 16") || !strings.Contains(out.String(), "GRANT pg_monitor") {
		t.Fatalf("grants 16: %d %s", code, out.String())
	}
	if code := run([]string{"db", "grants", "-engine", "postgresql", "-version", "14"}, &out, &errb); code != exitUsage {
		t.Errorf("grants 14: %d", code)
	}
	out.Reset()
	if code := run([]string{"db", "grants"}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "-- versao: 16") {
		t.Errorf("grants padrão (SQL Server 2022): %d", code)
	}
}
