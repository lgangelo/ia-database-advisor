//go:build unix

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/backupjobs"
)

func setupBackup(t *testing.T, crontab string) (cfg, root string) {
	t.Helper()
	cfg = setupPG(t, "postgresql17_ok.json")
	var out, errb bytes.Buffer
	if code := run(pgAddArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("db add: %d %s", code, out.String())
	}
	root = filepath.Join(t.TempDir(), "backups")
	t.Setenv(backupjobs.DirEnv, root)
	oldGOOS, oldEUID, oldRoot, oldLookup, oldStdin := setupGOOS, setupEUID, cronRoot, lookupUser, stdinFile
	setupGOOS = func() string { return "linux" }
	setupEUID = func() int { return 0 }
	cronRoot = t.TempDir()
	lookupUser = func(string) (int, int, error) { return os.Getuid(), os.Getgid(), nil }
	t.Cleanup(func() {
		setupGOOS, setupEUID, cronRoot, lookupUser, stdinFile = oldGOOS, oldEUID, oldRoot, oldLookup, oldStdin
	})
	dir := filepath.Join(cronRoot, "var/spool/cron")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "postgres"), []byte(crontab), 0o600); err != nil {
		t.Fatal(err)
	}
	return cfg, root
}

func answer(t *testing.T, text string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "stdin")
	if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	stdinFile = f
}

func TestBackupSetup(t *testing.T) {
	const crontab = "0 2 * * * pg_dump erp | gzip > /b/erp.gz\n0 3 * * 0 /opt/backup_site.sh\n"
	cfg, root := setupBackup(t, crontab)
	var out, errb bytes.Buffer
	answer(t, "s\nn\n")
	if code := run([]string{"backup", "setup", "-config", cfg}, &out, &errb); code != exitOK {
		t.Fatalf("código %d\n%s\n%s", code, out.String(), errb.String())
	}
	for _, want := range []string{"encontrados no cron: 2", "a cada 1 dia(s)", "a cada 7 dia(s)", "sudo crontab -e -u postgres",
		"backup run pg_dump -- /bin/bash -o pipefail -c 'pg_dump erp | gzip > /b/erp.gz'"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("saída sem %q:\n%s", want, out.String())
		}
	}
	rs, err := backupjobs.Read(root, time.Now())
	if err != nil || len(rs) != 1 || rs[0].Job.InstanceRef != pgRef || rs[0].Job.Interval() != 24*time.Hour {
		t.Fatalf("só a primeira foi aceita: %+v %v", rs, err)
	}
	b, err := os.ReadFile(filepath.Join(cronRoot, "var/spool/cron/postgres"))
	if err != nil || string(b) != crontab {
		t.Errorf("o cron não pode mudar: %q %v", b, err)
	}
	j, err := os.ReadFile(filepath.Join(root, "pg_dump", "job.json"))
	if err != nil || strings.Contains(string(j), "gzip") {
		t.Errorf("o comando não pode ser gravado: %s %v", j, err)
	}
}

func TestBackupRun(t *testing.T) {
	cfg, root := setupBackup(t, "")
	var out, errb bytes.Buffer
	if code := run([]string{"backup", "add", "-config", cfg, "-instance-ref", pgRef, "-name", "noturno", "-user", "postgres"}, &out, &errb); code != exitOK {
		t.Fatalf("add: %d %s", code, errb.String())
	}
	for _, c := range []struct {
		script string
		code   int
	}{{"echo copiado; exit 0", 0}, {"exit 7", 7}, {"kill -TERM $$", 143}} {
		out.Reset()
		errb.Reset()
		if got := run([]string{"backup", "run", "noturno", "--", "/bin/sh", "-c", c.script}, &out, &errb); got != c.code || errb.Len() != 0 {
			t.Errorf("%s: código %d, esperado %d (%s)", c.script, got, c.code, errb.String())
		}
		rs, err := backupjobs.Read(root, time.Now())
		if err != nil || len(rs) != 1 || rs[0].State.ExitCode != c.code || rs[0].State.LastSuccessAt.IsZero() {
			t.Errorf("%s: %+v %v", c.script, rs, err)
		}
		if c.code == 0 && out.String() != "copiado\n" {
			t.Errorf("a saída do backup passa direto: %q", out.String())
		}
	}
	out.Reset()
	if code := run([]string{"backup", "list"}, &out, &errb); code != exitOK || !strings.Contains(out.String(), "código de saída 143, último sucesso") {
		t.Errorf("list: %d %s", code, out.String())
	}
	if code := run([]string{"backup", "remove", "noturno"}, &out, &errb); code != exitOK {
		t.Errorf("remove: %d %s", code, errb.String())
	}
}

// O acompanhamento com problema nunca impede o backup.
func TestBackupRunNeverBlocks(t *testing.T) {
	setupBackup(t, "")
	for _, args := range [][]string{
		{"backup", "run", "sem-cadastro", "--", "/bin/sh", "-c", "echo feito"},
		{"backup", "run", "../x", "--", "/bin/sh", "-c", "echo feito"},
		{"backup", "run", "--", "/bin/sh", "-c", "echo feito"},
		{"backup", "run", "sem-cadastro", "/bin/sh", "-c", "echo feito"},
	} {
		var out, errb bytes.Buffer
		if code := run(args, &out, &errb); code != 0 || out.String() != "feito\n" || !strings.Contains(errb.String(), "AVISO") {
			t.Errorf("%v: %d %q %q", args, code, out.String(), errb.String())
		}
	}
	var out, errb bytes.Buffer
	if code := run([]string{"backup", "run", "x", "--", "/nao/existe"}, &out, &errb); code != 127 {
		t.Errorf("comando inexistente: %d", code)
	}
	if code := run([]string{"backup", "run", "x"}, &out, &errb); code != exitUsage {
		t.Errorf("sem comando: %d", code)
	}
}

func TestBackupNeedsRoot(t *testing.T) {
	cfg, _ := setupBackup(t, "")
	setupEUID = func() int { return 1000 }
	var out, errb bytes.Buffer
	if code := run([]string{"backup", "setup", "-config", cfg}, &out, &errb); code != exitUsage || !strings.Contains(errb.String(), "sudo") {
		t.Errorf("sem root: %d %s", code, errb.String())
	}
}
