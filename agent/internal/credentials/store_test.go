package credentials

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/logging"
)

const secret = "S3nh@-Muito-Secreta"

func entry(ref, name string) Entry {
	e := Entry{InstanceRef: ref, Name: name, Engine: "sqlserver", Host: "sql01", User: "advisor_monitor"}
	e.Password = logging.NewSecret(secret)
	e.IntervalSeconds = 60
	e.AddedAt = time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	return e
}

const (
	ref1 = "11111111-2222-4333-8444-555555555555"
	ref2 = "66666666-7777-4888-9999-aaaaaaaaaaaa"
)

func TestStoreRoundTrip(t *testing.T) {
	s := Open(t.TempDir())
	if all, err := s.List(); err != nil || len(all) != 0 {
		t.Fatalf("arquivo ausente = lista vazia: %v %v", all, err)
	}
	if err := s.Put(entry(ref1, "ERP")); err != nil {
		t.Fatal(err)
	}
	if err := s.Put(entry(ref2, "BI")); err != nil {
		t.Fatal(err)
	}
	e := entry(ref1, "ERP produção")
	e.Port = 1450
	if err := s.Put(e); err != nil { // substitui a mesma instância
		t.Fatal(err)
	}
	all, err := s.List()
	if err != nil || len(all) != 2 {
		t.Fatalf("lista: %v %v", all, err)
	}
	if all[0].Name != "BI" || all[1].Name != "ERP produção" || all[1].Port != 1450 {
		t.Errorf("ordem/substituição: %+v", all)
	}
	if all[1].Password.Reveal() != secret {
		t.Error("senha não voltou igual")
	}
	got, ok, err := s.Get(ref2)
	if err != nil || !ok || got.Name != "BI" {
		t.Fatalf("get: %+v %v %v", got, ok, err)
	}
	removed, err := s.Remove(ref2)
	if err != nil || !removed {
		t.Fatalf("remove: %v %v", removed, err)
	}
	if removed, _ := s.Remove(ref2); removed {
		t.Error("remover duas vezes")
	}
	if _, ok, _ := s.Get(ref2); ok {
		t.Error("continuou cadastrado")
	}
}

func TestPasswordProtectedOnDisk(t *testing.T) {
	s := Open(t.TempDir())
	if err := s.Put(entry(ref1, "ERP")); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(s.Path())
	if err != nil {
		t.Fatal(err)
	}
	var f fileFormat
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	scheme := f.Databases[0].Secret.Scheme
	if runtime.GOOS == "windows" {
		if scheme != "dpapi-machine" || strings.Contains(string(raw), secret) {
			t.Errorf("Windows: senha deveria estar cifrada com DPAPI (scheme %s)", scheme)
		}
	} else {
		fi, err := os.Stat(s.Path())
		if err != nil {
			t.Fatal(err)
		}
		ki, err := os.Stat(filepath.Join(filepath.Dir(s.Path()), KeyFileName))
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0o600 || ki.Mode().Perm() != 0o600 || scheme != "aes256gcm-keyfile" || strings.Contains(string(raw), secret) {
			t.Errorf("Linux: arquivo %v, chave %v, scheme %s", fi.Mode().Perm(), ki.Mode().Perm(), scheme)
		}
	}
	// A senha não aparece em fmt nem em JSON da entrada.
	e := entry(ref1, "ERP")
	b, _ := json.Marshal(e)
	if strings.Contains(fmt.Sprintf("%v %+v %#v", e, e, e), secret) || strings.Contains(string(b), secret) {
		t.Error("senha vazou em fmt/JSON")
	}
}

func TestEntryValidate(t *testing.T) {
	bad := map[string]func(*Entry){
		"instance-ref":  func(e *Entry) { e.InstanceRef = "abc" },
		"engine":        func(e *Entry) { e.Engine = "oracle" },
		"intervalo":     func(e *Entry) { e.IntervalSeconds = 5 },
		"intervalo max": func(e *Entry) { e.IntervalSeconds = 7200 },
		"senha":         func(e *Entry) { e.Password = logging.NewSecret("") },
	}
	for name, mut := range bad {
		e := entry(ref1, "x")
		mut(&e)
		if err := e.Validate(); err == nil {
			t.Errorf("%s: deveria falhar", name)
		}
	}
}

func TestCorruptFile(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	if err := os.WriteFile(s.Path(), []byte("{nao é json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.List(); err == nil {
		t.Error("arquivo corrompido deveria dar erro, não lista vazia")
	}
}

func TestWindowsAuthEntry(t *testing.T) {
	s := Open(t.TempDir())
	e := entry(ref1, "ERP")
	e.User, e.Password, e.Auth = "", logging.Secret{}, AuthWindows
	if err := s.Put(e); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(s.Path())
	if !strings.Contains(string(raw), `"auth": "windows"`) || !strings.Contains(string(raw), `"scheme": "none"`) {
		t.Fatalf("arquivo:\n%s", raw)
	}
	got, ok, err := s.Get(ref1)
	if err != nil || !ok || got.Auth != AuthWindows || !got.Password.Empty() || got.User != "" {
		t.Fatalf("entrada: %+v %v %v", got, ok, err)
	}
	bad := []func(*Entry){
		func(e *Entry) { e.User = "advisor_monitor" },
		func(e *Entry) { e.Password = logging.NewSecret("x") },
		func(e *Entry) { e.Engine = "postgresql" },
		func(e *Entry) { e.Auth = "kerberos" },
	}
	for i, f := range bad {
		b := e
		f(&b)
		if b.Validate() == nil {
			t.Errorf("caso %d deveria ser recusado: %+v", i, b)
		}
	}
	// "none" só vale para autenticação integrada: entrada com login e sem senha é recusada.
	f := fileFormat{Version: fileVersion, Databases: []fileEntry{{Entry: entry(ref2, "BI"), Secret: sealedSecret{Scheme: schemeNone}}}}
	b, _ := json.Marshal(f)
	if err := os.WriteFile(s.Path(), b, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.List(); err == nil {
		t.Error("login SQL sem senha deveria ser ilegível")
	}
}
