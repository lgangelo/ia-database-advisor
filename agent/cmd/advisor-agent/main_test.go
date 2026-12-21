package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVersionFlag(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"-version"}, &out, &errb); code != 0 {
		t.Fatalf("código %d: %s", code, errb.String())
	}
	if !strings.HasPrefix(out.String(), "advisor-agent ") {
		t.Fatalf("saída: %q", out.String())
	}
}

func TestCheckConfig(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "agent.json")
	content := `{"platformUrl":"https://advisor-app.exemplo.com.br","dataDir":"` + filepath.ToSlash(dir) + `"}`
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	if code := run([]string{"-config", p, "-check-config"}, &out, &errb); code != 0 {
		t.Fatalf("código %d: %s", code, errb.String())
	}

	bad := filepath.Join(dir, "ruim.json")
	_ = os.WriteFile(bad, []byte(`{"platformUrl":"http://exemplo.com.br","dataDir":"`+filepath.ToSlash(dir)+`"}`), 0o600)
	errb.Reset()
	if code := run([]string{"-config", bad, "-check-config"}, &out, &errb); code != 2 {
		t.Fatalf("configuração inválida deveria sair com 2, saiu %d", code)
	}
	if !strings.Contains(errb.String(), "platformUrl") {
		t.Fatalf("mensagem deveria apontar o campo: %s", errb.String())
	}
}

func TestUnknownFlag(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"-nao-existe"}, &out, &errb); code != 2 {
		t.Fatalf("código %d", code)
	}
}
