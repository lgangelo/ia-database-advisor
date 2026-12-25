package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"advisor/agent/internal/credentials"
	"advisor/agent/internal/dbsetup"
)

// fakePG simula o PostgreSQL local visto pelo psql do dono do servidor.
type fakePG struct {
	roleExists, roleSuper, recovery bool
	version                         string
	grantFails                      bool
	calls                           []string // entrada padrão de cada chamada do psql
	dropped                         bool
	restarts                        int
}

func setupSetup(t *testing.T, servers []dbsetup.Server) (string, *fakePG) {
	t.Helper()
	cfg := setupPG(t, "postgresql17_ok.json")
	f := &fakePG{version: "170002"}
	oldGOOS, oldEUID, oldDirs, oldRun, oldRestart, oldLogin, oldOwner, oldStdin :=
		setupGOOS, setupEUID, setupDirs, runAsOwner, restartAgent, setupLoginTest, ownerName, stdinFile
	setupGOOS = func() string { return "linux" }
	setupEUID = func() int { return 0 }
	dir := t.TempDir()
	setupDirs = []string{dir}
	ownerName = func(int) string { return "postgres" }
	discover = func([]string) []dbsetup.Server { return servers }
	runAsOwner = func(_ context.Context, srv dbsetup.Server, in string) (string, error) {
		f.calls = append(f.calls, in)
		switch {
		case strings.Contains(in, "concat_ws"):
			return f.version + "|localhost|" + tf(f.recovery) + "|" + tf(f.roleExists) + "|" + tf(f.roleSuper) + "|postgres|t\n", nil
		case strings.Contains(in, "DROP ROLE"):
			f.dropped = true
			return "", nil
		case strings.Contains(in, "ADVISOR_PASSWORD"):
			if f.grantFails {
				v := in[strings.Index(in, "SCRAM-SHA-256$"):]
				return "ERROR: syntax error\nLINE 1: ALTER ROLE x PASSWORD '" + v[:strings.Index(v, "'")] + "'", errors.New("exit status 3")
			}
			return "OK: papel de monitoramento pronto (pg_monitor e CONNECT no banco informado).\n", nil
		}
		return "", errors.New("chamada inesperada")
	}
	restartAgent = func() error { f.restarts++; return nil }
	setupLoginTest = func(context.Context, credentials.Entry) error { return nil }
	t.Cleanup(func() {
		setupGOOS, setupEUID, setupDirs, runAsOwner, restartAgent, setupLoginTest, ownerName, stdinFile =
			oldGOOS, oldEUID, oldDirs, oldRun, oldRestart, oldLogin, oldOwner, oldStdin
		discover = dbsetup.Discover
	})
	return cfg, f
}

func tf(b bool) string {
	if b {
		return "t"
	}
	return "f"
}

var oneServer = []dbsetup.Server{{Port: 5432, SocketDir: "/var/run/postgresql", OwnerUID: 26, OwnerGID: 26}}

func setupArgs(cfg string, extra ...string) []string {
	return append([]string{"db", "setup", "-config", cfg, "-engine", "postgresql", "-instance-ref", pgRef, "-name", "ERP"}, extra...)
}

func TestDBSetupPostgreSQL(t *testing.T) {
	cfg, f := setupSetup(t, oneServer)
	var out, errb bytes.Buffer
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"PostgreSQL 17 da porta 5432", "como o usuário de sistema postgres", "criar o papel advisor_agent",
		"postgresql-17.sql", "verificador SCRAM", "Não altera pg_hba.conf", "Papel advisor_agent pronto", "[ok      ] pg_monitor",
		"cadastrado", "Serviço do agente reiniciado"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	if f.restarts != 1 || f.dropped || len(f.calls) != 2 {
		t.Fatalf("reinícios %d, apagou %v, chamadas %d", f.restarts, f.dropped, len(f.calls))
	}
	// O psql recebe o verificador, nunca a senha; a senha só fica no cofre local.
	e, found, err := credentials.Open(filepath.Dir(cfg)).Get(pgRef)
	if err != nil || !found || e.User != "advisor_agent" || e.Host != "127.0.0.1" || e.Port != 5432 || e.Database != "postgres" {
		t.Fatalf("entrada %+v %v %v", e, found, err)
	}
	pw := e.Password.Reveal()
	if len(pw) != 43 || strings.Contains(f.calls[1], pw) || !strings.Contains(f.calls[1], "\\set ADVISOR_PASSWORD 'SCRAM-SHA-256$4096:") {
		t.Fatalf("senha %d caracteres; entrada do psql:\n%s", len(pw), f.calls[1][:200])
	}
	if !strings.Contains(f.calls[1], "-- versao: 17") || !strings.Contains(f.calls[1], "\\set ADVISOR_LOGIN 'advisor_agent'") {
		t.Error("não rodou o script da versão com o papel")
	}
	b, _ := os.ReadFile(filepath.Join(filepath.Dir(cfg), "databases.json"))
	if strings.Contains(out.String()+errb.String()+string(b), pw) {
		t.Fatal("a senha apareceu na saída ou no arquivo")
	}
}

func TestDBSetupConfirmation(t *testing.T) {
	cfg, f := setupSetup(t, oneServer)
	r, w, _ := os.Pipe()
	w.WriteString("n\n")
	w.Close()
	stdinFile = r
	var out, errb bytes.Buffer
	if code := run(setupArgs(cfg), &out, &errb); code != exitFailure || !strings.Contains(out.String(), "Nada foi feito") {
		t.Fatalf("código %d\n%s", code, out.String())
	}
	if len(f.calls) != 1 || f.restarts != 0 {
		t.Fatalf("depois do não: %d chamadas", len(f.calls))
	}
	r, w, _ = os.Pipe()
	w.WriteString("s\n")
	w.Close()
	stdinFile = r
	out.Reset()
	if code := run(setupArgs(cfg, "-no-restart"), &out, &errb); code != exitOK || f.restarts != 0 ||
		!strings.Contains(out.String(), "Reinicie o serviço do agente") {
		t.Fatalf("com sim e -no-restart: %d %d\n%s", code, f.restarts, out.String())
	}
}

func TestDBSetupExistingRole(t *testing.T) {
	cfg, f := setupSetup(t, oneServer)
	f.roleExists = true
	var out, errb bytes.Buffer
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitUsage ||
		!strings.Contains(errb.String(), "não troca a senha de um papel em uso") || !strings.Contains(errb.String(), "-user advisor_agent_2") {
		t.Fatalf("código %d\n%s", code, errb.String())
	}
	if len(f.calls) != 1 {
		t.Fatal("mexeu no papel existente sem -reuse-role")
	}
	out.Reset()
	if code := run(setupArgs(cfg, "-yes", "-reuse-role"), &out, &errb); code != exitOK || !strings.Contains(out.String(), "TROCAR a senha") {
		t.Fatalf("-reuse-role: %d\n%s", code, out.String())
	}
	f.roleSuper = true
	errb.Reset()
	if code := run(setupArgs(cfg, "-yes", "-reuse-role", "-user", "postgres"), &out, &errb); code != exitUsage ||
		!strings.Contains(errb.String(), "é superusuário") {
		t.Fatalf("superusuário: %d %s", code, errb.String())
	}
}

func TestDBSetupUndo(t *testing.T) {
	// Login por senha recusado (pg_hba.conf): apaga o papel criado e explica.
	cfg, f := setupSetup(t, oneServer)
	setupLoginTest = func(context.Context, credentials.Entry) error {
		return errors.New(`FATAL: no pg_hba.conf entry for host "127.0.0.1", user "advisor_agent" (SQLSTATE 28000)`)
	}
	var out, errb bytes.Buffer
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitFailure || !f.dropped ||
		!strings.Contains(out.String(), "host  postgres  advisor_agent  127.0.0.1/32  scram-sha-256") ||
		!strings.Contains(out.String(), "foi apagado") {
		t.Fatalf("código %d apagou %v\n%s", code, f.dropped, out.String())
	}
	if _, found, _ := credentials.Open(filepath.Dir(cfg)).Get(pgRef); found {
		t.Fatal("gravou a credencial mesmo com o login recusado")
	}
	// Script falhou: a saída do psql não pode mostrar o verificador.
	cfg, f = setupSetup(t, oneServer)
	f.grantFails = true
	out.Reset()
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitFailure || !f.dropped ||
		strings.Contains(strings.ReplaceAll(out.String(), "SCRAM-SHA-256$<oculto>", ""), "SCRAM-SHA-256$") {
		t.Fatalf("código %d\n%s", code, out.String())
	}
	// Papel reaproveitado (-reuse-role) nunca é apagado.
	cfg, f = setupSetup(t, oneServer)
	f.roleExists = true
	setupLoginTest = func(context.Context, credentials.Entry) error { return errors.New("recusado") }
	if code := run(setupArgs(cfg, "-yes", "-reuse-role"), &out, &errb); code != exitFailure || f.dropped {
		t.Fatalf("reuse: código %d apagou %v", code, f.dropped)
	}
}

func TestDBSetupRefusals(t *testing.T) {
	two := append([]dbsetup.Server{}, oneServer[0], dbsetup.Server{Port: 5433, SocketDir: "/tmp", OwnerUID: 26})
	cases := []struct {
		name    string
		servers []dbsetup.Server
		prep    func(*fakePG)
		args    []string
		code    int
		want    string
	}{
		{"nenhum", nil, nil, nil, exitUsage, "nenhum PostgreSQL local encontrado"},
		{"dois", two, nil, nil, exitUsage, "-port 5433"},
		{"porta errada", oneServer, nil, []string{"-port", "6000"}, exitUsage, "nenhum PostgreSQL local na porta 6000"},
		{"réplica", oneServer, func(f *fakePG) { f.recovery = true }, nil, exitUsage, "réplica"},
		{"antigo", oneServer, func(f *fakePG) { f.version = "140009" }, nil, exitPermission, "PostgreSQL 14 não é suportado"},
		{"papel inválido", oneServer, nil, []string{"-user", `x";drop`}, exitUsage, "-user inválido"},
		{"socket do root", []dbsetup.Server{{Port: 5432, SocketDir: "/tmp"}}, nil, nil, exitUsage, "é do root"},
		{"engine", oneServer, nil, []string{"-engine", "oracle"}, exitUsage, "db grants -engine oracle"},
	}
	for _, c := range cases {
		cfg, f := setupSetup(t, c.servers)
		if c.prep != nil {
			c.prep(f)
		}
		var out, errb bytes.Buffer
		if code := run(setupArgs(cfg, append(c.args, "-yes")...), &out, &errb); code != c.code || !strings.Contains(errb.String(), c.want) {
			t.Errorf("%s: código %d (esperado %d)\n%s", c.name, code, c.code, errb.String())
		}
		if len(f.calls) > 1 {
			t.Errorf("%s: rodou o script mesmo recusando", c.name)
		}
	}
	cfg, _ := setupSetup(t, oneServer)
	setupEUID = func() int { return 1000 }
	var out, errb bytes.Buffer
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "rode com sudo") {
		t.Errorf("sem root: %d %s", code, errb.String())
	}
	setupEUID = func() int { return 0 }
	setupGOOS = func() string { return "windows" }
	errb.Reset()
	if code := run(setupArgs(cfg, "-yes"), &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "só para Linux") {
		t.Errorf("windows: %d %s", code, errb.String())
	}
}
