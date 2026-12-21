package fsperm

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func skipOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("no Windows as permissões são a ACL do instalador")
	}
}

func perm(t *testing.T, path string) os.FileMode {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Mode().Perm()
}

func TestPrivateDirCriaCom0700(t *testing.T) {
	skipOnWindows(t)
	dir := filepath.Join(t.TempDir(), "a", "b")
	if err := PrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	if got := perm(t, dir); got != 0o700 {
		t.Fatalf("permissão %o, esperado 700", got)
	}
}

func TestPrivateDirCorrigeDiretorioExistente(t *testing.T) {
	skipOnWindows(t)
	dir := filepath.Join(t.TempDir(), "dados")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := PrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	if got := perm(t, dir); got != 0o700 {
		t.Fatalf("permissão %o, esperado 700", got)
	}
}

func TestPrivateDirRecusaLinkEDiretorioCompartilhado(t *testing.T) {
	skipOnWindows(t)
	base := t.TempDir()
	alvo := filepath.Join(base, "alvo")
	if err := os.Mkdir(alvo, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(alvo, link); err != nil {
		t.Fatal(err)
	}
	if err := PrivateDir(link); err == nil {
		t.Fatal("link simbólico aceito")
	}
	if got := perm(t, alvo); got != 0o755 {
		t.Fatalf("o destino do link mudou de permissão: %o", got)
	}

	shared := filepath.Join(base, "compartilhado")
	if err := os.Mkdir(shared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0o777|os.ModeSticky); err != nil {
		t.Fatal(err)
	}
	if err := PrivateDir(shared); err == nil {
		t.Fatal("diretório com bit sticky aceito")
	}
}

func TestPrivateFile(t *testing.T) {
	skipOnWindows(t)
	dir := t.TempDir()
	if err := PrivateFile(filepath.Join(dir, "nao-existe")); err != nil {
		t.Fatalf("arquivo ausente deveria ser ignorado: %v", err)
	}
	f := filepath.Join(dir, "buffer.db")
	if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := PrivateFile(f); err != nil {
		t.Fatal(err)
	}
	if got := perm(t, f); got != 0o600 {
		t.Fatalf("permissão %o, esperado 600", got)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(f, link); err != nil {
		t.Fatal(err)
	}
	if err := PrivateFile(link); err == nil {
		t.Fatal("link simbólico aceito")
	}
}
