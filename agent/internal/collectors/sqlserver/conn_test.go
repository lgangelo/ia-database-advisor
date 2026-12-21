package sqlserver

import (
	"errors"
	"fmt"
	"net/url"
	"runtime"
	"strings"
	"testing"

	"advisor/agent/internal/logging"
)

const pw = "S3nh@ Forte/;=%'x"

func TestTargetDSN(t *testing.T) {
	tg := Target{Host: "sql01", User: "advisor_monitor", Password: logging.NewSecret(pw), TrustServerCertificate: true}
	u, err := url.Parse(tg.dsn())
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	if u.Host != "sql01:1433" || q.Get("encrypt") != "true" || q.Get("TrustServerCertificate") != "true" || q.Get("database") != "master" {
		t.Errorf("dsn: host=%s query=%v", u.Host, q)
	}
	if p, _ := u.User.Password(); p != pw {
		t.Error("senha não sobreviveu ao escape da URL")
	}
	named := Target{Host: "sql02", Instance: "ERP", User: "u", Password: logging.NewSecret("p")}
	u, _ = url.Parse(named.dsn())
	if u.Host != "sql02" || u.Path != "/ERP" {
		t.Errorf("instância nomeada: %s %s", u.Host, u.Path)
	}
	if fmt.Sprintf("%v %+v", tg, tg) != "" && strings.Contains(fmt.Sprintf("%v %+v", tg, tg), pw) {
		t.Error("Target impresso expõe a senha")
	}
}

func TestTargetValidate(t *testing.T) {
	ok := Target{Host: "h", User: "u", Password: logging.NewSecret("p")}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	bad := []Target{
		{User: "u", Password: logging.NewSecret("p")},
		{Host: "h", Password: logging.NewSecret("p")},
		{Host: "h", User: "u"},
		{Host: "h", User: "u", Password: logging.NewSecret("p"), Port: 70000},
		{Host: "h", User: "u", Password: logging.NewSecret("p"), Encrypt: "talvez"},
	}
	for i, b := range bad {
		if err := b.Validate(); err == nil {
			t.Errorf("caso %d deveria falhar", i)
		}
	}
}

func TestScrubRemovesPassword(t *testing.T) {
	d := &DB{secret: pw}
	inner := fakeSQLError(18456)
	for _, form := range secretForms(pw) {
		err := d.scrub(fmt.Errorf("falhou em sqlserver://u:%s@h: %w", form, inner))
		if strings.Contains(err.Error(), form) {
			t.Errorf("senha (%q) ficou na mensagem: %s", form, err)
		}
		var se interface{ SQLErrorNumber() int32 }
		if !errors.As(err, &se) || se.SQLErrorNumber() != 18456 {
			t.Error("a cadeia de erros deveria continuar classificável")
		}
	}
	plain := errors.New("sem segredo")
	if d.scrub(plain) != plain {
		t.Error("erro sem senha deveria passar igual")
	}
}

func TestOpenDoesNotLeakPassword(t *testing.T) {
	_, err := Open(Target{Host: "h", User: "u", Password: logging.NewSecret(pw), Encrypt: "talvez"})
	if err == nil || strings.Contains(err.Error(), pw) {
		t.Fatalf("erro: %v", err)
	}
}

func TestTargetIntegrated(t *testing.T) {
	tg := Target{Host: "sql01", Integrated: true}
	err := tg.Validate()
	if runtime.GOOS != "windows" {
		if err == nil || err.Error() != ErrIntegratedNotWindows {
			t.Fatalf("fora do Windows deveria recusar: %v", err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(tg.dsn())
	if err != nil {
		t.Fatal(err)
	}
	if u.User != nil || u.Query().Get("authenticator") != "winsspi" {
		t.Fatalf("dsn integrado: %s", u.Redacted())
	}
	withUser := Target{Host: "sql01", Integrated: true, User: "sa", Password: logging.NewSecret("x")}
	if withUser.Validate() == nil {
		t.Fatal("integrado com login e senha deveria ser recusado")
	}
}
