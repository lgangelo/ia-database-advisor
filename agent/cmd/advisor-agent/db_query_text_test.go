package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// answer troca a entrada padrão pela resposta dada à pergunta de confirmação.
func answer(t *testing.T, text string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "resposta.txt")
	if err := os.WriteFile(path, []byte(text+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	old := stdinFile
	stdinFile = f
	t.Cleanup(func() { stdinFile = old; f.Close() })
}

func TestDBQueryText(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	var out, errb bytes.Buffer
	if code := run(addArgs(cfg), &out, &errb); code != exitOK {
		t.Fatalf("add: %d %s", code, errb.String())
	}
	file := filepath.Join(filepath.Dir(cfg), "query-text-"+testRef+".json")
	exists := func() bool { _, err := os.Stat(file); return err == nil }
	cmd := func(want int, text string, args ...string) {
		t.Helper()
		out.Reset()
		errb.Reset()
		full := append([]string{"db", "query-text", args[0], "-config", cfg, "-instance-ref", testRef}, args[1:]...)
		if code := run(full, &out, &errb); code != want || !strings.Contains(out.String(), text) {
			t.Fatalf("%v: código %d (esperado %d), sem %q\n%s%s", args, code, want, text, out.String(), errb.String())
		}
	}

	if exists() {
		t.Fatal("cadastrar o banco não pode ligar o texto das consultas")
	}
	cmd(exitOK, "DESLIGADO", "status")
	answer(t, "")
	cmd(exitFailure, "Nada foi ligado", "on")
	if exists() {
		t.Fatal("ligou sem confirmação")
	}
	answer(t, "s")
	cmd(exitOK, "Ligado", "on")
	if !exists() {
		t.Fatal("não gravou a autorização")
	}
	cmd(exitOK, "LIGADO", "status")
	cmd(exitOK, "já está ligado", "on")
	cmd(exitOK, "desligado", "off")
	if exists() {
		t.Fatal("off não apagou a autorização")
	}
	cmd(exitOK, "já estava desligado", "off")
	cmd(exitOK, "Ligado", "on", "-yes")
	if code := run([]string{"db", "remove", "-config", cfg, "-instance-ref", testRef}, &out, &errb); code != exitOK || exists() {
		t.Fatalf("remover o banco apaga a autorização: %d", code)
	}
}

func TestDBQueryTextUsage(t *testing.T) {
	cfg := setupDB(t, "sqlserver2019_ok.json")
	var out, errb bytes.Buffer
	for _, args := range [][]string{
		{"db", "query-text"},
		{"db", "query-text", "ligar"},
		{"db", "query-text", "on", "-config", cfg, "-instance-ref", testRef},
		{"db", "query-text", "on", "-config", cfg, "-instance-ref", testRef, "sobra"},
	} {
		if code := run(args, &out, &errb); code != exitUsage {
			t.Errorf("%v: código %d", args, code)
		}
	}
}
