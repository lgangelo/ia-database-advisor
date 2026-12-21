package main

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/collectors/sqlserver/sqlservertest"
)

const testRef = "0b6f2c1e-6f7a-4c8e-9a51-3d2f4b5c6d7e"

// setupDB troca a conexão real pelos resultados gravados e a entrada padrão por um arquivo com
// a senha. Devolve o caminho da configuração.
func setupDB(t *testing.T, fixture string) string {
	t.Helper()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "agent.json")
	content := `{"platformUrl":"https://advisor-app.exemplo.com.br","dataDir":"` + filepath.ToSlash(dir) + `"}`
	if err := os.WriteFile(cfg, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	pwFile := filepath.Join(dir, "senha.txt")
	if err := os.WriteFile(pwFile, []byte("Senha-De-Teste-123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(pwFile)
	if err != nil {
		t.Fatal(err)
	}
	oldStdin, oldConnect := stdinFile, connect
	stdinFile = f
	connect = func(sqlserver.Target) (sqlserver.Querier, func() error, error) {
		r, err := sqlservertest.Load(filepath.Join("..", "..", "internal", "collectors", "sqlserver", "testdata", fixture))
		return r, func() error { return nil }, err
	}
	t.Cleanup(func() { stdinFile, connect = oldStdin, oldConnect; f.Close() })
	return cfg
}

func addArgs(cfg string) []string {
	return []string{"db", "add", "-config", cfg, "-instance-ref", testRef, "-name", "ERP", "-host", "sql01",
		"-user", "advisor_monitor", "-password-stdin", "-trust-server-certificate", "-interval", "30s"}
}

func TestDBAddSavesAfterSuccessfulCheck(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	var out, errb bytes.Buffer
	if code := run(addArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"SQL Server 2019 15.0.4415.2", "Query Store ligado (pelo cliente) em 1: app", "[ok      ] VIEW SERVER STATE", "sqlserver.query_store", "Cobertura parcial", "[parcial  ] sqlserver.table_stats — cobertura parcial: estatísticas desatualizadas (DB-009)", "[parcial  ] sqlserver.index_usage", "cadastrado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	if strings.Contains(out.String()+errb.String(), "Senha-De-Teste-123") {
		t.Fatal("a senha apareceu na saída")
	}
	out.Reset()
	if code := run([]string{"db", "list", "-config", cfg}, &out, &errb); code != exitOK || !strings.Contains(out.String(), testRef) || !strings.Contains(out.String(), "30s") {
		t.Fatalf("list: %d %s", code, out.String())
	}
	if strings.Contains(out.String(), "Senha-De-Teste-123") {
		t.Fatal("list mostrou a senha")
	}
	out.Reset()
	if code := run([]string{"db", "test", "-config", cfg, "-instance-ref", testRef}, &out, &errb); code != exitOK {
		t.Fatalf("test: %d %s", code, out.String())
	}
	if code := run([]string{"db", "remove", "-config", cfg, "-instance-ref", testRef}, &out, &errb); code != exitOK {
		t.Fatalf("remove: %d", code)
	}
}

func TestDBAddShowsExactMissingGrants(t *testing.T) {
	cfg := setupDB(t, "sqlserver2025_missing_permissions.json")
	var out, errb bytes.Buffer
	if code := run(addArgs(cfg), &out, &errb); code != exitPermission {
		t.Fatalf("código %d, esperado %d\n%s", code, exitPermission, out.String())
	}
	for _, want := range []string{
		"[FALTANDO] VIEW SERVER PERFORMANCE STATE",
		"GRANT VIEW SERVER PERFORMANCE STATE TO [monitor]]teste];",
		"GRANT CONNECT ANY DATABASE TO [monitor]]teste];",
		"advisor-agent db grants -version 2025",
		"Nada foi gravado",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	out.Reset()
	run([]string{"db", "list", "-config", cfg}, &out, &errb)
	if !strings.Contains(out.String(), "Nenhum banco cadastrado") {
		t.Errorf("não deveria ter gravado: %s", out.String())
	}
}

func TestDBAddFailures(t *testing.T) {
	cases := map[string]int{
		"sqlserver2016_unsupported.json": exitPermission,
		"sqlserver_unreachable.json":     exitFailure,
		"sqlserver_login_failed.json":    exitFailure,
	}
	for fixture, want := range cases {
		cfg := setupDB(t, fixture)
		var out, errb bytes.Buffer
		if code := run(addArgs(cfg), &out, &errb); code != want {
			t.Errorf("%s: código %d, esperado %d\n%s", fixture, code, want, out.String())
		}
	}
}

func TestDBAddUsageErrors(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	var out, errb bytes.Buffer
	args := addArgs(cfg)
	args[5] = "nao-e-uuid"
	if code := run(args, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "instance-ref") {
		t.Errorf("instance-ref inválido: %d %s", code, errb.String())
	}
	if code := run([]string{"db"}, &out, &errb); code != exitUsage {
		t.Errorf("db sem comando: %d", code)
	}
	if code := run([]string{"db", "voar"}, &out, &errb); code != exitUsage {
		t.Errorf("comando desconhecido: %d", code)
	}
}

func TestDBGrants(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"db", "grants", "-version", "2017"}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "GRANT VIEW SERVER STATE TO") {
		t.Fatalf("2017: %d %s", code, out.String())
	}
	out.Reset()
	if code := run([]string{"db", "grants", "-version", "2025"}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "GRANT VIEW SERVER PERFORMANCE STATE TO") {
		t.Fatalf("2025: %d %s", code, out.String())
	}
	if code := run([]string{"db", "grants", "-version", "2016"}, &out, &errb); code != exitUsage {
		t.Errorf("2016: %d", code)
	}
}

func TestReadLine(t *testing.T) {
	got, err := readLine(strings.NewReader("abc\r\nresto"))
	if err != nil || got != "abc" {
		t.Errorf("%q %v", got, err)
	}
	got, _ = readLine(strings.NewReader("sem-quebra"))
	if got != "sem-quebra" {
		t.Errorf("%q", got)
	}
}

func TestDBAddWindowsAuth(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	var got sqlserver.Target
	inner := connect
	connect = func(tg sqlserver.Target) (sqlserver.Querier, func() error, error) { got = tg; return inner(tg) }
	args := []string{"db", "add", "-config", cfg, "-instance-ref", testRef, "-name", "ERP", "-host", "localhost", "-auth", "windows"}
	var out, errb bytes.Buffer
	code := run(args, &out, &errb)
	if runtime.GOOS != "windows" {
		if code != exitUsage || !strings.Contains(errb.String(), "só funciona com o agente rodando no Windows") {
			t.Fatalf("fora do Windows: %d %s", code, errb.String())
		}
		return
	}
	if code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	if !got.Integrated || got.User != "" || !got.Password.Empty() {
		t.Fatalf("alvo: %+v", got)
	}
	for _, want := range []string{"usa a SUA conta do Windows", `NT SERVICE\AdvisorAgent`, `CREATE LOGIN [NT SERVICE\AdvisorAgent] FROM WINDOWS;`, "cadastrado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	out.Reset()
	if code := run([]string{"db", "list", "-config", cfg}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "autenticação do Windows") {
		t.Fatalf("list: %d %s", code, out.String())
	}
	if code := run([]string{"db", "test", "-config", cfg, "-instance-ref", testRef}, &out, &errb); code != exitOK || !got.Integrated {
		t.Fatalf("test: %d", code)
	}
}

func TestDBAddWindowsAuthUsage(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	base := []string{"db", "add", "-config", cfg, "-instance-ref", testRef, "-host", "sql01"}
	cases := map[string][]string{
		"com login":    append(append([]string{}, base...), "-auth", "windows", "-user", "x"),
		"com senha":    append(append([]string{}, base...), "-auth", "windows", "-password-stdin"),
		"postgresql":   append(append([]string{}, base...), "-auth", "windows", "-engine", "postgresql"),
		"desconhecida": append(append([]string{}, base...), "-auth", "kerberos"),
	}
	for name, args := range cases {
		var out, errb bytes.Buffer
		if code := run(args, &out, &errb); code != exitUsage || errb.Len() == 0 {
			t.Errorf("%s: %d %q", name, code, errb.String())
		}
	}
}

func TestServiceLogin(t *testing.T) {
	for _, h := range []string{"localhost", "127.0.0.1", ".", "(local)"} {
		if l, local := serviceLogin(h); !local || l != `NT SERVICE\AdvisorAgent` {
			t.Errorf("%s: %s %v", h, l, local)
		}
	}
	if me, err := os.Hostname(); err == nil && me != "" {
		if _, local := serviceLogin(strings.ToUpper(me)); !local {
			t.Error("o próprio nome da máquina é local")
		}
	}
	if l, local := serviceLogin("sql-remoto-01"); local || !strings.HasSuffix(l, "$") || !strings.Contains(l, `\`) {
		t.Errorf("remoto: %s %v", l, local)
	}
}
