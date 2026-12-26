//go:build !windows

package credentials

import (
	"os"
	"path/filepath"
	"testing"
)

// O temporário trocado por um link depois de aberto não leva o chmod/chown para o alvo do link.
func TestProtectIgnoraLinkNoLugarDoTemporario(t *testing.T) {
	dir := t.TempDir()
	victim := filepath.Join(t.TempDir(), "alvo")
	if err := os.WriteFile(victim, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(victim, 0o644); err != nil {
		t.Fatal(err)
	}
	tmp, err := os.CreateTemp(dir, ".databases-*.tmp")
	if err != nil {
		t.Fatal(err)
	}
	defer tmp.Close()
	if err := tmp.Chmod(0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(tmp.Name()); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, tmp.Name()); err != nil {
		t.Fatal(err)
	}
	if err := protect(tmp, dir); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(victim)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o644 {
		t.Fatalf("o alvo do link mudou para %o", fi.Mode().Perm())
	}
	open, err := tmp.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if open.Mode().Perm() != 0o600 {
		t.Fatalf("o arquivo aberto ficou %o, esperado 600", open.Mode().Perm())
	}
}
