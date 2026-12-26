package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/oracle/oracletest"
	"advisor/agent/internal/credentials"
)

const oraRef = "0193f6c2-7a1b-7c3d-8e4f-0000000000c1"

// setupOra troca a conexão Oracle pelos resultados gravados (além do que setupDB faz).
func setupOra(t *testing.T, fixture string) string {
	t.Helper()
	cfg := setupDB(t, "sqlserver2019_ok.json")
	old := connectOra
	connectOra = func(tg oracle.Target) (oracle.Querier, func() error, error) {
		if err := tg.Validate(); err != nil {
			return nil, nil, err
		}
		r, err := oracletest.Load(filepath.Join("..", "..", "internal", "collectors", "oracle", "testdata", fixture))
		return r, func() error { return nil }, err
	}
	t.Cleanup(func() { connectOra = old })
	return cfg
}

func oraAddArgs(cfg string) []string {
	return []string{"db", "add", "-config", cfg, "-engine", "oracle", "-instance-ref", oraRef, "-name", "Oracle Free",
		"-host", "127.0.0.1", "-service", "FREE", "-user", "C##ADVISOR_MONITOR", "-password-stdin", "-interval", "15s"}
}

func TestDBAddOracle(t *testing.T) {
	cfg := setupOra(t, "oracle26ai_cdb_ok.json")
	var out, errb bytes.Buffer
	if code := run(oraAddArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"Oracle 26ai (23.26.0.0.0), edição FREE, primary, CDB, contêiner CDB$ROOT, PDBs visíveis: 1",
		"Contêineres coletados: CDB$ROOT, FREEPDB1", "[ok      ] SELECT ON SYS.V_$SESSION", "[ok      ] oracle.query_stats",
		"[ok      ] oracle.tablespaces", "[ok      ] oracle.rman", "[ok      ] oracle.standby", "[ok      ] oracle.routines", "cadastrado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	if strings.Contains(out.String()+errb.String(), "Senha-De-Teste-123") {
		t.Fatal("a senha apareceu na saída")
	}
	out.Reset()
	if code := run([]string{"db", "list", "-config", cfg}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "127.0.0.1:1521/FREE") {
		t.Fatalf("list: %d %s", code, out.String())
	}
	b, err := os.ReadFile(filepath.Join(filepath.Dir(cfg), "databases.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "Senha-De-Teste-123") || !strings.Contains(string(b), `"service": "FREE"`) {
		t.Errorf("arquivo de credenciais:\n%s", b)
	}
	e, found, err := credentials.Open(filepath.Dir(cfg)).Get(oraRef)
	if err != nil || !found || e.Engine != "oracle" || e.Password.Reveal() != "Senha-De-Teste-123" {
		t.Fatalf("entrada: %+v %v %v", e, found, err)
	}
	out.Reset()
	if code := run([]string{"db", "test", "-config", cfg, "-instance-ref", oraRef}, &out, &errb); code != exitOK {
		t.Fatalf("test: %d %s", code, out.String())
	}
}

func TestDBAddOracleMissingGrants(t *testing.T) {
	cfg := setupOra(t, "oracle21c_missing_grants.json")
	var out, errb bytes.Buffer
	if code := run(oraAddArgs(cfg), &out, &errb); code != exitPermission {
		t.Fatalf("código %d, esperado %d\n%s", code, exitPermission, out.String())
	}
	for _, want := range []string{"[FALTANDO] SELECT ON SYS.V_$LOCK", "[FALTANDO] SELECT ON SYS.V_$SQLSTATS",
		"[opcional] SELECT ON SYS.CDB_SCHEDULER_JOBS",
		`GRANT SELECT ON SYS.V_$LOCK TO "ADVISOR" CONTAINER=ALL;`, "como SYSDBA no CDB$ROOT",
		"advisor-agent db grants -engine oracle -version 21", "Nada foi gravado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
}

// Usuário criado pelo script antigo: o cadastro passa e diz o que falta liberar.
func TestDBAddOracleOptionalGrants(t *testing.T) {
	cfg := setupOra(t, "oracle19c_old_grants.json")
	var out, errb bytes.Buffer
	if code := run(oraAddArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"[opcional] SELECT ON SYS.V_$RMAN_BACKUP_JOB_DETAILS", "Só faltam leituras opcionais",
		"[desligado] oracle.routines", `GRANT SELECT ON SYS.CDB_SCHEDULER_JOBS TO "ADVISOR_MONITOR";`, "cadastrado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
}

func TestDBAddOracleRefusals(t *testing.T) {
	cases := map[string]struct {
		code int
		text string
	}{
		"oracle19c_rac.json":        {exitPermission, "UNSUPPORTED_RAC"},
		"oracle23ai_old.json":       {exitPermission, "23.26"},
		"oracle_no_dictionary.json": {exitPermission, "[FALTANDO] SELECT ON SYS.V_$INSTANCE"},
		"oracle_unreachable.json":   {exitFailure, "CONNECTION_FAILED"},
		"oracle_bad_password.json":  {exitFailure, "AUTH_FAILED"},
		"oracle19c_noncdb_ok.json":  {exitOK, "não-CDB"},
	}
	for fixture, want := range cases {
		cfg := setupOra(t, fixture)
		var out, errb bytes.Buffer
		if code := run(oraAddArgs(cfg), &out, &errb); code != want.code || !strings.Contains(out.String(), want.text) {
			t.Errorf("%s: código %d, esperado %d com %q\n%s%s", fixture, code, want.code, want.text, out.String(), errb.String())
		}
	}
}

func TestDBAddOracleFlags(t *testing.T) {
	cfg := setupOra(t, "oracle26ai_cdb_ok.json")
	var out, errb bytes.Buffer
	args := append(oraAddArgs(cfg), "-sslmode", "require")
	if code := run(args, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "-service e -tls") {
		t.Errorf("flag do PostgreSQL no Oracle: %d %s", code, errb.String())
	}
	errb.Reset()
	args = append(oraAddArgs(cfg), "-tls", "talvez")
	if code := run(args, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "-tls") {
		t.Errorf("tls inválido: %d %s", code, errb.String())
	}
	errb.Reset()
	noService := []string{"db", "add", "-config", cfg, "-engine", "oracle", "-instance-ref", oraRef, "-host", "h", "-user", "u", "-password-stdin"}
	if code := run(noService, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "service name") {
		t.Errorf("sem -service: %d %s", code, errb.String())
	}
}

func TestDBGrantsOracle(t *testing.T) {
	for release, header := range map[string]string{"19": "-- versao: 19", "21": "-- versao: 21", "26": "-- versao: 23"} {
		var out, errb bytes.Buffer
		if code := run([]string{"db", "grants", "-engine", "oracle", "-version", release}, &out, &errb); code != exitOK ||
			!strings.Contains(out.String(), header) || !strings.Contains(out.String(), "GRANT CREATE SESSION") {
			t.Errorf("grants %s: %d %s", release, code, errb.String())
		}
	}
	var out, errb bytes.Buffer
	if code := run([]string{"db", "grants", "-engine", "oracle", "-version", "23"}, &out, &errb); code != exitUsage {
		t.Errorf("grants 23 (23ai fora do suporte): %d", code)
	}
}

func TestDBGrantsOut(t *testing.T) {
	path := filepath.Join(t.TempDir(), "advisor-grants.sql")
	var out, errb bytes.Buffer
	if code := run([]string{"db", "grants", "-engine", "oracle", "-version", "26", "-out", path}, &out, &errb); code != exitOK {
		t.Fatalf("código %d: %s", code, errb.String())
	}
	b, err := os.ReadFile(path)
	if err != nil || !strings.HasPrefix(string(b), "-- Usuário de monitoramento") || strings.Contains(out.String(), "GRANT") {
		t.Fatalf("arquivo %q (%v), saída %q", b[:min(len(b), 60)], err, out.String())
	}
}
