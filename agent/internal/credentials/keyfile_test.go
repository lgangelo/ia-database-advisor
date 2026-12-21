package credentials

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// A cifra com chave local é a do Linux; roda em qualquer sistema porque não depende do SO.
func TestKeyFileSealRoundTrip(t *testing.T) {
	dir := t.TempDir()
	s, err := keyFileSeal(dir, ref1, secret)
	if err != nil {
		t.Fatal(err)
	}
	if s.Scheme != schemeKeyFile || strings.Contains(s.Data, secret) {
		t.Fatalf("selado: %+v", s)
	}
	if got, err := keyFileUnseal(dir, ref1, s); err != nil || got != secret {
		t.Fatalf("abrir: %q %v", got, err)
	}
	// Mesma senha, outro nonce.
	if s2, _ := keyFileSeal(dir, ref1, secret); s2.Data == s.Data {
		t.Error("nonce repetido")
	}
	// Copiada para outra instância, não abre.
	if _, err := keyFileUnseal(dir, ref2, s); err == nil {
		t.Error("senha de outra entrada abriu")
	}
	key, err := os.ReadFile(filepath.Join(dir, KeyFileName))
	if err != nil || len(key) != keySize {
		t.Fatalf("chave: %d bytes %v", len(key), err)
	}
	if runtime.GOOS != "windows" {
		if fi, _ := os.Stat(filepath.Join(dir, KeyFileName)); fi.Mode().Perm() != 0o600 {
			t.Errorf("chave com permissão %v", fi.Mode().Perm())
		}
	}
	// Sem a chave (só o databases.json copiado para outro lugar), a senha não sai.
	other := t.TempDir()
	if _, err := keyFileUnseal(other, ref1, s); err == nil || !strings.Contains(err.Error(), "não existe") {
		t.Errorf("sem chave: %v", err)
	}
	// Chave trocada.
	if err := os.WriteFile(filepath.Join(other, KeyFileName), make([]byte, keySize), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := keyFileUnseal(other, ref1, s); err == nil || strings.Contains(err.Error(), secret) {
		t.Errorf("chave trocada: %v", err)
	}
	// Chave truncada.
	if err := os.WriteFile(filepath.Join(other, KeyFileName), []byte("curta"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadKey(other, true); err == nil || !strings.Contains(err.Error(), "inválida") {
		t.Errorf("chave curta: %v", err)
	}
}

func TestKeyFileConcurrentCreate(t *testing.T) {
	dir := t.TempDir()
	var wg sync.WaitGroup
	keys := make([][]byte, 8)
	for i := range keys {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			k, err := loadKey(dir, true)
			if err != nil {
				t.Error(err)
			}
			keys[i] = k
		}(i)
	}
	wg.Wait()
	for _, k := range keys[1:] {
		if string(k) != string(keys[0]) {
			t.Fatal("duas chaves diferentes criadas ao mesmo tempo")
		}
	}
	left, _ := filepath.Glob(filepath.Join(dir, ".credentials-*"))
	if len(left) != 0 {
		t.Errorf("temporários sobrando: %v", left)
	}
}

// Entrada antiga do Linux (senha em claro) é lida e recifrada na próxima gravação.
func TestLegacyPlainUpgrade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("formato legado só existiu no Linux")
	}
	dir := t.TempDir()
	old := fileFormat{Version: fileVersion, Databases: []fileEntry{{Entry: entry(ref1, "ERP"), Secret: sealedSecret{Scheme: schemeLegacyPlain, Data: secret}}}}
	b, _ := json.Marshal(old)
	if err := os.WriteFile(filepath.Join(dir, FileName), b, 0o600); err != nil {
		t.Fatal(err)
	}
	s := Open(dir)
	if e, ok, err := s.Get(ref1); err != nil || !ok || e.Password.Reveal() != secret {
		t.Fatalf("legado: %v %v", ok, err)
	}
	if err := s.Put(entry(ref2, "BI")); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(s.Path())
	if strings.Contains(string(raw), secret) || strings.Contains(string(raw), schemeLegacyPlain) {
		t.Fatalf("legado não foi recifrado:\n%s", raw)
	}
	if e, ok, err := s.Get(ref1); err != nil || !ok || e.Password.Reveal() != secret {
		t.Fatalf("depois de recifrar: %v %v", ok, err)
	}
}

// Diretório de dados que é um arquivo: erro que diz isso, em leitura e em gravação.
func TestDataDirIsFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "advisor-agent")
	if err := os.WriteFile(path, []byte("binário"), 0o600); err != nil {
		t.Fatal(err)
	}
	s := Open(path)
	for name, err := range map[string]error{"list": func() error { _, err := s.List(); return err }(), "put": s.Put(entry(ref1, "ERP"))} {
		if err == nil || !strings.Contains(err.Error(), "o diretório de dados "+path+" é um arquivo") || strings.Contains(err.Error(), "ler ") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
