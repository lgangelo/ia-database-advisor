package dbsetup

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// Vetor da RFC 7677 (usuário "user", senha "pencil"): a assinatura do servidor calculada com o
// ServerKey do verificador tem de ser a da RFC; o StoredKey foi conferido com o crypto do Node.
func TestSCRAMVerifierRFC7677(t *testing.T) {
	salt, _ := base64.StdEncoding.DecodeString("W22ZaJ0SNY7soEsUEjb6gQ==")
	v, err := SCRAMVerifier("pencil", salt, 4096)
	if err != nil {
		t.Fatal(err)
	}
	want := "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU="
	if v != want {
		t.Fatalf("verificador:\n got %s\nwant %s", v, want)
	}
	serverKey, _ := base64.StdEncoding.DecodeString(v[strings.LastIndex(v, ":")+1:])
	am := "n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0"
	h := hmac.New(sha256.New, serverKey)
	h.Write([]byte(am))
	if got := base64.StdEncoding.EncodeToString(h.Sum(nil)); got != "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=" {
		t.Fatalf("assinatura do servidor %s", got)
	}
	if _, err := SCRAMVerifier("senha com espaço", salt, 4096); err == nil {
		t.Fatal("senha fora do ASCII imprimível devia ser recusada")
	}
}

func TestNewPasswordAndVerifier(t *testing.T) {
	a, _ := NewPassword()
	b, _ := NewPassword()
	if len(a) != 43 || a == b || strings.ContainsAny(a, "'\"$`\\ ;|&") {
		t.Fatalf("senha %q / %q", a, b)
	}
	v, err := NewSCRAMVerifier(a)
	if err != nil || strings.Contains(v, a) || !strings.HasPrefix(v, "SCRAM-SHA-256$4096:") {
		t.Fatalf("verificador %q %v", v, err)
	}
	out := RedactVerifier("LINE 1: ALTER ROLE x PASSWORD '" + v + "';")
	if strings.Contains(out, v) || !strings.Contains(out, "SCRAM-SHA-256$<oculto>") {
		t.Fatalf("redação: %s", out)
	}
}

func TestValidRole(t *testing.T) {
	for _, ok := range []string{"advisor_agent", "a", "_x9"} {
		if !ValidRole(ok) {
			t.Errorf("%q devia valer", ok)
		}
	}
	for _, bad := range []string{"", "Advisor", "a-b", "a b", `a"b`, "9a", strings.Repeat("a", 64), "x;drop"} {
		if ValidRole(bad) {
			t.Errorf("%q devia ser recusado", bad)
		}
	}
}

func TestDiscover(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("sockets unix e dono do arquivo: só no Linux")
	}
	run, tmp := t.TempDir(), t.TempDir()
	listen := func(dir string, port string) {
		l, err := net.Listen("unix", filepath.Join(dir, ".s.PGSQL."+port))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
	}
	listen(run, "5432")
	listen(tmp, "5432") // mesmo servidor nos dois diretórios
	listen(tmp, "5433")
	os.WriteFile(filepath.Join(run, ".s.PGSQL.5432.lock"), []byte("x"), 0o600)
	os.WriteFile(filepath.Join(run, ".s.PGSQL.6000"), []byte("não é socket"), 0o600)
	link := filepath.Join(t.TempDir(), "link")
	os.Symlink(run, link)
	got := Discover([]string{link, run, tmp, "/nao/existe"})
	if len(got) != 2 || got[0].Port != 5432 || got[0].SocketDir != link || got[1].Port != 5433 || got[1].SocketDir != tmp {
		t.Fatalf("%+v", got)
	}
	if got[0].OwnerUID != os.Getuid() {
		t.Fatalf("dono %d, esperado %d", got[0].OwnerUID, os.Getuid())
	}
}
