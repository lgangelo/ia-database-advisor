package main

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/oracle/oracletest"
	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/collectors/sqlserver/sqlservertest"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/dbsetup"
)

const adminPw = "Senha-De-Teste-123" // A que setupDB deixa na entrada padrão.

// fakeSQLAdmin é o SQL Server visto pelo administrador.
type fakeSQLAdmin struct {
	*sqlservertest.Replay
	notSysadmin   bool
	windowsOnly   int64
	loginExists   int64
	loginSysadmin int64
	badCert       bool
	createFails   bool
	targets       []sqlserver.Target
	execs         []string
}

func (f *fakeSQLAdmin) Query(ctx context.Context, database, query string) ([]sqlserver.Row, error) {
	switch {
	case strings.Contains(query, "windows_only"):
		return []sqlserver.Row{{"windows_only": f.windowsOnly}}, nil
	case strings.Contains(query, "login_exists"):
		return []sqlserver.Row{{"login_exists": f.loginExists, "login_sysadmin": f.loginSysadmin, "msdb_user": int64(0)}}, nil
	}
	rows, err := f.Replay.Query(ctx, database, query)
	if err != nil || len(rows) != 1 || rows[0]["is_sysadmin"] == nil {
		return rows, err
	}
	r := sqlserver.Row{}
	for k, v := range rows[0] {
		r[k] = v
	}
	r["is_sysadmin"] = map[bool]int64{true: 0, false: 1}[f.notSysadmin]
	return []sqlserver.Row{r}, nil
}

func (f *fakeSQLAdmin) Exec(_ context.Context, batches ...string) error {
	all := strings.Join(batches, "\nGO\n")
	f.execs = append(f.execs, all)
	if f.createFails && strings.Contains(all, "CREATE LOGIN") {
		return errors.New("mssql: perto de " + all)
	}
	return nil
}

// setupNetwork prepara o sistema falso; o restante vem de setupDB.
func setupNetwork(t *testing.T, system string) *int {
	t.Helper()
	restarts := 0
	oldGOOS, oldEUID, oldElevated, oldRestart, oldWait := setupGOOS, setupEUID, setupElevated, restartAgent, undoWait
	setupGOOS = func() string { return system }
	setupEUID = func() int { return 0 }
	setupElevated = func() bool { return true }
	restartAgent = func() error { restarts++; return nil }
	undoWait = 0
	t.Cleanup(func() {
		setupGOOS, setupEUID, setupElevated, restartAgent, undoWait = oldGOOS, oldEUID, oldElevated, oldRestart, oldWait
	})
	return &restarts
}

func setupSQLAdmin(t *testing.T, system string) (string, *fakeSQLAdmin, *int) {
	t.Helper()
	cfg := setupDB(t, "sqlserver2019_ok.json")
	restarts := setupNetwork(t, system)
	r, err := sqlservertest.Load(filepath.Join("..", "..", "internal", "collectors", "sqlserver", "testdata", "sqlserver2019_ok.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeSQLAdmin{Replay: r}
	oldConnect, oldLocal := connectSQLAdmin, localSQLServers
	connectSQLAdmin = func(tg sqlserver.Target) (sqlAdmin, func() error, error) {
		f.targets = append(f.targets, tg)
		if f.badCert && !tg.TrustServerCertificate {
			return nil, nil, errors.New("TLS Handshake failed: tls: failed to verify certificate: x509: certificate signed by unknown authority")
		}
		return f, func() error { return nil }, nil
	}
	localSQLServers = func() []dbsetup.SQLServer { return nil }
	t.Cleanup(func() { connectSQLAdmin, localSQLServers = oldConnect, oldLocal })
	return cfg, f, restarts
}

func sqlSetupArgs(cfg string, extra ...string) []string {
	return append([]string{"db", "setup", "-config", cfg, "-engine", "sqlserver", "-instance-ref", testRef, "-name", "ERP"}, extra...)
}

func runSetup(args []string) (int, string, string) {
	var out, errb bytes.Buffer
	code := run(args, &out, &errb)
	return code, out.String(), errb.String()
}

func TestDBSetupSQLServerWithSQLLogin(t *testing.T) {
	cfg, f, restarts := setupSQLAdmin(t, "linux")
	code, out, errs := runSetup(sqlSetupArgs(cfg, "-host", "sql01,14330", "-admin-password-stdin", "-yes"))
	if code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out, errs)
	}
	tg := f.targets[0]
	if tg.User != "sa" || tg.Password.Reveal() != adminPw || tg.Integrated || tg.Host != "sql01" || tg.Port != 14330 || tg.TrustServerCertificate || tg.Encrypt != "true" {
		t.Fatalf("acesso administrativo: %+v", tg)
	}
	e, found, err := credentials.Open(filepath.Dir(cfg)).Get(testRef)
	if err != nil || !found {
		t.Fatalf("credencial: %v %v", found, err)
	}
	pw := e.Password.Reveal()
	if e.User != "advisor_agent" || len(pw) != 30 || e.Host != "sql01" || e.Port != 14330 || e.TrustServerCertificate {
		t.Errorf("entrada: %+v", e)
	}
	if len(f.execs) != 1 || !strings.Contains(f.execs[0], "CREATE LOGIN [advisor_agent] WITH PASSWORD = N'"+pw+"'") ||
		!strings.Contains(f.execs[0], "GRANT SELECT ON dbo.backupset TO [advisor_agent];") {
		t.Errorf("comandos: %q", f.execs)
	}
	if strings.Contains(out+errs, pw) || strings.Contains(out+errs, adminPw) {
		t.Error("senha na saída")
	}
	if *restarts != 1 || !strings.Contains(out, "Com o login sa, criar o login advisor_agent") || !strings.Contains(out, "[ok      ] sqlserver.") {
		t.Errorf("reinícios %d\n%s", *restarts, out)
	}
}

func TestDBSetupSQLServerWindowsAccount(t *testing.T) {
	cfg, f, _ := setupSQLAdmin(t, "windows")
	f.windowsOnly = 1
	localSQLServers = func() []dbsetup.SQLServer { return []dbsetup.SQLServer{{Instance: "ERP", Port: 50123, TCP: true}} }
	typed(t, "\ns\n") // Endereço: o padrão. Continuar: sim.
	code, out, errs := runSetup(sqlSetupArgs(cfg))
	if code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out, errs)
	}
	if tg := f.targets[0]; !tg.Integrated || tg.User != "" || tg.Host != "127.0.0.1" || tg.Port != 50123 || tg.Instance != "ERP" || !tg.TrustServerCertificate {
		t.Fatalf("acesso administrativo: %+v", tg)
	}
	e, _, err := credentials.Open(filepath.Dir(cfg)).Get(testRef)
	if err != nil || e.Auth != credentials.AuthWindows || e.User != "" || !e.Password.Empty() || e.Port != 50123 {
		t.Errorf("entrada: %+v %v", e, err)
	}
	if !strings.HasPrefix(f.execs[0], `CREATE LOGIN [NT SERVICE\AdvisorAgent] FROM WINDOWS`) || !strings.Contains(out, "sem senha") {
		t.Errorf("comandos: %q\n%s", f.execs, out)
	}
}

func TestDBSetupSQLServerCertificate(t *testing.T) {
	for _, c := range []struct {
		name, answers string
		args          []string
		code          int
		connections   int
	}{
		{"aceita", "s\ns\n", nil, exitOK, 2},
		{"não aceita", "\n", nil, exitFailure, 1},
		{"-yes não aceita por conta própria", "", []string{"-yes"}, exitFailure, 1},
		{"opção explícita", "s\n", []string{"-trust-server-certificate"}, exitOK, 1},
	} {
		cfg, f, _ := setupSQLAdmin(t, "windows")
		f.badCert = true
		typed(t, c.answers)
		code, out, errs := runSetup(sqlSetupArgs(cfg, append([]string{"-host", "sql01"}, c.args...)...))
		if code != c.code || len(f.targets) != c.connections {
			t.Errorf("%s: código %d, %d conexões\n%s\n%s", c.name, code, len(f.targets), out, errs)
		}
		e, found, _ := credentials.Open(filepath.Dir(cfg)).Get(testRef)
		if found != (c.code == exitOK) || (found && !e.TrustServerCertificate) {
			t.Errorf("%s: entrada %v %+v", c.name, found, e)
		}
	}
}

func TestDBSetupSQLServerUndo(t *testing.T) {
	failed := func(tg sqlserver.Target) (sqlserver.Querier, func() error, error) {
		r, err := sqlservertest.Load(filepath.Join("..", "..", "internal", "collectors", "sqlserver", "testdata", "sqlserver_login_failed.json"))
		return r, func() error { return nil }, err
	}
	args := []string{"-host", "sql01", "-admin-password-stdin", "-yes"}

	cfg, f, restarts := setupSQLAdmin(t, "linux")
	connect = failed
	code, out, _ := runSetup(sqlSetupArgs(cfg, args...))
	if code != exitFailure || len(f.execs) != 2 || !strings.Contains(f.execs[1], "DROP LOGIN [advisor_agent]") ||
		!strings.Contains(f.execs[1], "DROP USER [advisor_agent]") || !strings.Contains(out, "foi apagado") || *restarts != 0 {
		t.Errorf("login recusado: %d %q\n%s", code, f.execs, out)
	}
	if _, found, _ := credentials.Open(filepath.Dir(cfg)).Get(testRef); found {
		t.Error("gravou a credencial de um login que não entra")
	}

	cfg, f, _ = setupSQLAdmin(t, "linux")
	f.createFails = true
	code, out, _ = runSetup(sqlSetupArgs(cfg, args...))
	if code != exitFailure || len(f.execs) != 2 || !strings.Contains(out, "[REDACTED]") || strings.Contains(out, f.password(t)) {
		t.Errorf("criação recusada: %d\n%s", code, out)
	}

	cfg, f, _ = setupSQLAdmin(t, "linux")
	f.loginExists = 1
	connect = failed
	code, out, _ = runSetup(sqlSetupArgs(cfg, append(args, "-reuse-role")...))
	if code != exitFailure || len(f.execs) != 1 || !strings.HasPrefix(f.execs[0], "ALTER LOGIN [advisor_agent] WITH PASSWORD") || !strings.Contains(out, "não foi apagado") {
		t.Errorf("login existente nunca é apagado: %d %q\n%s", code, f.execs, out)
	}
}

// password é a senha gerada, tirada do comando que chegou ao banco.
func (f *fakeSQLAdmin) password(t *testing.T) string {
	t.Helper()
	_, rest, ok := strings.Cut(f.execs[0], "PASSWORD = N'")
	pw, _, _ := strings.Cut(rest, "'")
	if !ok || len(pw) != 30 {
		t.Fatalf("sem senha no comando")
	}
	return pw
}

func TestDBSetupSQLServerRefusals(t *testing.T) {
	two := []dbsetup.SQLServer{{Port: 1433, TCP: true}, {Instance: "ERP", Port: 50123, TCP: true}}
	for _, c := range []struct {
		name, system string
		local        []dbsetup.SQLServer
		prep         func(*fakeSQLAdmin)
		args         []string
		code         int
		want         string
	}{
		{"duas instâncias", "windows", two, nil, nil, exitUsage, "-instance ERP"},
		{"TCP desligado", "windows", []dbsetup.SQLServer{{Instance: "SQLEXPRESS"}}, nil, nil, exitFailure, "TCP/IP desligado"},
		{"sem ser sysadmin", "windows", nil, func(f *fakeSQLAdmin) { f.notSysadmin = true }, nil, exitPermission, "não é sysadmin"},
		{"login em uso", "windows", nil, func(f *fakeSQLAdmin) { f.loginExists = 1 }, nil, exitUsage, "-reuse-role"},
		{"login sysadmin", "windows", nil, func(f *fakeSQLAdmin) { f.loginExists, f.loginSysadmin = 1, 1 }, []string{"-reuse-role"}, exitUsage, "é sysadmin"},
		{"só Windows, de outro servidor", "windows", nil, func(f *fakeSQLAdmin) { f.windowsOnly = 1 }, []string{"-host", "sql01"}, exitUsage, "só aceita contas do Windows"},
		{"login inválido", "windows", nil, nil, []string{"-user", "a]b"}, exitUsage, "-user inválido"},
		{"endereço inválido", "windows", nil, nil, []string{"-host", "a b"}, exitUsage, "endereço inválido"},
		{"opção do Oracle", "windows", nil, nil, []string{"-service", "X"}, exitUsage, "-service não vale para sqlserver"},
	} {
		cfg, f, restarts := setupSQLAdmin(t, c.system)
		localSQLServers = func() []dbsetup.SQLServer { return c.local }
		if c.prep != nil {
			c.prep(f)
		}
		code, _, errs := runSetup(sqlSetupArgs(cfg, append(c.args, "-yes")...))
		if code != c.code || !strings.Contains(errs, c.want) || len(f.execs) != 0 || *restarts != 0 {
			t.Errorf("%s: código %d, comandos %q\n%s", c.name, code, f.execs, errs)
		}
	}
	cfg, f, _ := setupSQLAdmin(t, "windows")
	setupElevated = func() bool { return false }
	if code, _, errs := runSetup(sqlSetupArgs(cfg, "-yes")); code != exitUsage || !strings.Contains(errs, "como administrador") || len(f.targets) != 0 {
		t.Errorf("sem elevação: %d %s", code, errs)
	}
}

func TestParseSQLHost(t *testing.T) {
	for _, c := range []struct {
		text, instance string
		port           int
		wantHost       string
		wantInstance   string
		wantPort       int
	}{
		{"sql01", "", 0, "sql01", "", 0},
		{`sql01\ERP`, "", 0, "sql01", "ERP", 0},
		{"sql01.empresa.local, 14330", "", 0, "sql01.empresa.local", "", 14330},
		{`.\SQLEXPRESS`, "", 0, "127.0.0.1", "SQLEXPRESS", 0},
		{"(local)", "ERP", 50123, "127.0.0.1", "ERP", 50123},
		{"10.0.0.5,1500", "", 1433, "10.0.0.5", "", 1433},
		{"::1", "", 0, "::1", "", 0},
	} {
		h, i, p, err := parseSQLHost(c.text, c.instance, c.port)
		if err != nil || h != c.wantHost || i != c.wantInstance || p != c.wantPort {
			t.Errorf("%q: %q %q %d %v", c.text, h, i, p, err)
		}
	}
	for _, bad := range []string{"a b", "sql01,x", "sql01,70000", "sql01;x", `sql01\a b`, "sql01/x", "-sql01", "a@b"} {
		if _, _, _, err := parseSQLHost(bad, "", 0); err == nil {
			t.Errorf("%q devia ser recusado", bad)
		}
	}
}

// fakeOraAdmin é o Oracle visto pelo SYS.
type fakeOraAdmin struct {
	*oracletest.Replay
	container string
	role      string
	exists    int64
	days      string
	targets   []oracle.Target
	execs     []string
}

func (f *fakeOraAdmin) Query(ctx context.Context, query string) ([]oracle.Row, error) {
	switch {
	case strings.Contains(query, "dba_profiles"):
		return []oracle.Row{{"days": f.days}}, nil
	case strings.Contains(query, "dba_users"):
		return []oracle.Row{{"n": f.exists}}, nil
	}
	rows, err := f.Replay.Query(ctx, query)
	if err != nil || len(rows) != 1 || rows[0]["con_name"] == nil {
		return rows, err
	}
	r := oracle.Row{}
	for k, v := range rows[0] {
		r[k] = v
	}
	if f.container != "" {
		r["con_name"] = f.container
	}
	if f.role != "" {
		r["database_role"] = f.role
	}
	return []oracle.Row{r}, nil
}

func (f *fakeOraAdmin) Exec(_ context.Context, statements ...string) error {
	f.execs = append(f.execs, statements...)
	return nil
}

func setupOraAdmin(t *testing.T, monitorFixture string) (string, *fakeOraAdmin, *int) {
	t.Helper()
	cfg := setupOra(t, monitorFixture)
	restarts := setupNetwork(t, "linux")
	r, err := oracletest.Load(filepath.Join("..", "..", "internal", "collectors", "oracle", "testdata", "oracle26ai_cdb_ok.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeOraAdmin{Replay: r, days: "UNLIMITED"}
	old := connectOraAdmin
	connectOraAdmin = func(tg oracle.Target) (oraAdmin, func() error, error) {
		f.targets = append(f.targets, tg)
		return f, func() error { return nil }, nil
	}
	t.Cleanup(func() { connectOraAdmin = old })
	return cfg, f, restarts
}

func oraSetupArgs(cfg string, extra ...string) []string {
	return append([]string{"db", "setup", "-config", cfg, "-engine", "oracle", "-instance-ref", oraRef, "-name", "ERP",
		"-admin-password-stdin", "-yes"}, extra...)
}

func TestDBSetupOracle(t *testing.T) {
	cfg, f, restarts := setupOraAdmin(t, "oracle26ai_cdb_ok.json")
	f.days = "180"
	code, out, errs := runSetup(oraSetupArgs(cfg, "-host", "ora01", "-service", "FREE"))
	if code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out, errs)
	}
	if tg := f.targets[0]; tg.User != "SYS" || !tg.SYSDBA || !tg.NativeEncryption || tg.Password.Reveal() != adminPw {
		t.Fatalf("acesso administrativo: %+v", tg)
	}
	e, found, err := credentials.Open(filepath.Dir(cfg)).Get(oraRef)
	if err != nil || !found {
		t.Fatalf("credencial: %v %v", found, err)
	}
	pw := e.Password.Reveal()
	if e.User != "C##ADVISOR_AGENT" || len(pw) != 30 || e.Service != "FREE" || e.Host != "ora01" {
		t.Errorf("entrada: %+v", e)
	}
	if len(f.execs) != 1 || !strings.HasPrefix(f.execs[0], "DECLARE") || !strings.Contains(f.execs[0], "q'~"+pw+"~'") {
		t.Errorf("comandos: %q", f.execs)
	}
	if strings.Contains(out+errs, pw) || strings.Contains(out+errs, adminPw) {
		t.Error("senha na saída")
	}
	if *restarts != 1 || !strings.Contains(out, "vence a senha do usuário em 180 dias") {
		t.Errorf("reinícios %d\n%s", *restarts, out)
	}
}

func TestDBSetupOraclePDBAndLoopback(t *testing.T) {
	cfg, f, _ := setupOraAdmin(t, "oracle26ai_cdb_ok.json")
	f.container = "FREEPDB1"
	code, out, errs := runSetup(oraSetupArgs(cfg, "-service", "FREEPDB1"))
	if code != exitOK || len(f.execs) != 2 || f.execs[0] != "ALTER SESSION SET CONTAINER = CDB$ROOT" {
		t.Fatalf("código %d %q\n%s\n%s", code, f.execs, out, errs)
	}
	if tg := f.targets[0]; tg.Host != "127.0.0.1" || tg.NativeEncryption {
		t.Errorf("na própria máquina: %+v", tg)
	}
	if strings.Contains(out, "vence a senha") {
		t.Error("senha sem vencimento não gera aviso")
	}
}

func TestDBSetupOracleUndoAndRefusals(t *testing.T) {
	cfg, f, _ := setupOraAdmin(t, "oracle_bad_password.json")
	code, out, _ := runSetup(oraSetupArgs(cfg, "-service", "FREE"))
	if code != exitFailure || len(f.execs) != 2 || f.execs[1] != `DROP USER "C##ADVISOR_AGENT"` || !strings.Contains(out, "foi apagado") {
		t.Errorf("login recusado: %d %q\n%s", code, f.execs, out)
	}
	if _, found, _ := credentials.Open(filepath.Dir(cfg)).Get(oraRef); found {
		t.Error("gravou a credencial de um usuário que não entra")
	}
	for _, c := range []struct {
		name string
		prep func(*fakeOraAdmin)
		args []string
		want string
	}{
		{"sem serviço", nil, nil, "service name"},
		{"usuário em uso", func(f *fakeOraAdmin) { f.exists = 1 }, []string{"-service", "FREE"}, "-reuse-role"},
		{"réplica", func(f *fakeOraAdmin) { f.role = "PHYSICAL STANDBY" }, []string{"-service", "FREE"}, "réplica"},
		{"nome sem C##", nil, []string{"-service", "FREE", "-user", "advisor"}, "C##ADVISOR"},
		{"nome inválido", nil, []string{"-service", "FREE", "-user", `a"b`}, "-user inválido"},
		{"opção do SQL Server", nil, []string{"-service", "FREE", "-instance", "X"}, "-instance não vale para oracle"},
	} {
		cfg, f, restarts := setupOraAdmin(t, "oracle26ai_cdb_ok.json")
		if c.prep != nil {
			c.prep(f)
		}
		code, _, errs := runSetup(oraSetupArgs(cfg, c.args...))
		if code != exitUsage || !strings.Contains(errs, c.want) || len(f.execs) != 0 || *restarts != 0 {
			t.Errorf("%s: código %d, comandos %q\n%s", c.name, code, f.execs, errs)
		}
	}
}
