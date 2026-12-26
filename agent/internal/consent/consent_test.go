package consent

import (
	"bytes"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/payload"
)

const (
	ref    = "0193f6a0-1111-7222-8333-444455556666"
	target = "sqlserver|sql01|1433|||"
)

var now = time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

func TestStoreLifecycle(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	if c, err := s.Get(ref, target); c != nil || err != nil {
		t.Fatalf("desligado por padrão: %v %v", c, err)
	}
	c, created, err := s.Enable(ref, target, now)
	if err != nil || !created || !uuidRe.MatchString(c.ID) {
		t.Fatalf("ligar: %+v %v %v", c, created, err)
	}
	if again, created, err := s.Enable(ref, target, now.Add(time.Hour)); err != nil || created || again.ID != c.ID {
		t.Fatalf("ligar de novo não muda nada: %+v %v %v", again, created, err)
	}
	if other, _ := s.Get(ref, "sqlserver|sql02|1433|||"); other != nil {
		t.Error("a autorização de um servidor não vale para outro")
	}
	if ok, err := s.Disable(ref); !ok || err != nil {
		t.Fatalf("desligar: %v %v", ok, err)
	}
	if ok, err := s.Disable(ref); ok || err != nil {
		t.Fatalf("desligar de novo: %v %v", ok, err)
	}
	next, created, err := s.Enable(ref, target, now.Add(time.Hour))
	if err != nil || !created || next.ID == c.ID {
		t.Fatalf("religar cria outro id: %+v %v", next, err)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "*.tmp")); len(left) != 0 {
		t.Errorf("sobrou temporário: %v", left)
	}
}

func TestStoreRejectsBadFiles(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	for _, bad := range []string{"", "../../etc/passwd", ref + "/x", "query"} {
		if _, _, err := s.Enable(bad, target, now); err == nil {
			t.Errorf("aceitou o ref %q", bad)
		}
	}
	path := filepath.Join(dir, "query-text-"+ref+".json")
	for name, body := range map[string]string{
		"vazio":        "",
		"não é JSON":   "ligado",
		"outro banco":  `{"version":1,"instanceRef":"0193f6a0-1111-7222-8333-000000000000","consentId":"` + ref + `","enabledAt":"2026-12-26T12:00:00Z","target":"` + target + `"}`,
		"sem id":       `{"version":1,"instanceRef":"` + ref + `","enabledAt":"2026-12-26T12:00:00Z","target":"` + target + `"}`,
		"outra versão": `{"version":2,"instanceRef":"` + ref + `","consentId":"` + ref + `","enabledAt":"2026-12-26T12:00:00Z","target":"` + target + `"}`,
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if c, err := s.Get(ref, target); c != nil || err != nil {
			t.Errorf("%s: %+v %v", name, c, err)
		}
	}
}

func TestTargetIgnoresLogin(t *testing.T) {
	a := credentials.Entry{Engine: "postgresql", Host: "PG01", Port: 5432, Database: "erp", User: "a"}
	b := a
	b.User, b.Host = "outro", "pg01"
	if Target(a) != Target(b) {
		t.Error("trocar o login não muda o servidor autorizado")
	}
	b.Database = "folha"
	if Target(a) == Target(b) {
		t.Error("outro banco é outro alvo")
	}
}

func gateWith(t *testing.T, cfg *payload.QueryTextConfig) (*Gate, Consent) {
	t.Helper()
	s := Open(t.TempDir())
	c, _, err := s.Enable(ref, target, now)
	if err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	g := &Gate{
		Store: s,
		Config: func() *payload.AgentConfig {
			return &payload.AgentConfig{Instances: []payload.InstanceConfig{{InstanceRef: ref, QueryText: cfg}}}
		},
		Log: slog.New(slog.NewTextHandler(&logs, nil)),
	}
	g.Register(ref, target)
	return g, c
}

func TestGateNeedsBothSides(t *testing.T) {
	g, c := gateWith(t, nil)
	if g.Allowed(ref) != "" {
		t.Error("sem a resposta da plataforma não envia")
	}
	if r := g.Report(); len(r) != 1 || r[0].ConsentID != c.ID {
		t.Fatalf("heartbeat: %+v", r)
	}

	cfg := &payload.QueryTextConfig{}
	g, c = gateWith(t, cfg)
	cfg.AcceptedConsentID = &c.ID
	if g.Allowed(ref) != c.ID {
		t.Error("as duas pontas de acordo: envia")
	}
	if g.Allowed("0193f6a0-1111-7222-8333-000000000000") != "" {
		t.Error("banco não registrado")
	}
	other := "0193f6a0-1111-7222-8333-0000000000ff"
	cfg.AcceptedConsentID = &other
	if g.Allowed(ref) != "" {
		t.Error("a plataforma não liga com um id que inventou")
	}
	cfg.AcceptedConsentID = &c.ID
	if _, err := g.Store.Disable(ref); err != nil {
		t.Fatal(err)
	}
	if g.Allowed(ref) != "" {
		t.Error("desligado aqui vale na hora, mesmo com a plataforma aceitando")
	}
	if r := g.Report(); r == nil || len(r) != 0 {
		t.Errorf("desligado: lista vazia, não ausente: %#v", r)
	}
}

func TestGateRevokedErasesLocalConsent(t *testing.T) {
	cfg := &payload.QueryTextConfig{}
	g, c := gateWith(t, cfg)
	cfg.RevokedConsentID = &c.ID
	if g.Allowed(ref) != "" {
		t.Error("revogado não envia")
	}
	if r := g.Report(); len(r) != 0 {
		t.Errorf("revogado não é declarado: %+v", r)
	}
	if got, _ := g.Store.Get(ref, target); got != nil {
		t.Error("a autorização revogada deveria ter sido apagada")
	}
	// Um consentimento novo não é afetado pela revogação do antigo.
	if _, _, err := g.Store.Enable(ref, target, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if r := g.Report(); len(r) != 1 || strings.EqualFold(r[0].ConsentID, c.ID) {
		t.Errorf("consentimento novo: %+v", r)
	}
}

func TestAllowItemRechecksConsent(t *testing.T) {
	cfg := &payload.QueryTextConfig{}
	g, c := gateWith(t, cfg)
	cfg.AcceptedConsentID = &c.ID
	text := "SELECT ?"
	item := func(id string) buffer.Item {
		b, err := payload.NewQueryTextBatch(now, "0.5.0", payload.QueryTextSet{InstanceRef: ref, ConsentID: id,
			Texts: []payload.QueryText{{Database: "erp", QueryID: "1", Text: &text}}})
		if err != nil {
			t.Fatal(err)
		}
		it, err := payload.ToItem(b)
		if err != nil {
			t.Fatal(err)
		}
		return it
	}
	mine := item(c.ID)
	if !g.AllowItem(mine) {
		t.Error("autorizado")
	}
	if g.AllowItem(item("0193f6a0-1111-7222-8333-0000000000ff")) || g.AllowItem(buffer.Item{Body: []byte("x")}) {
		t.Error("outro id ou lote ilegível não sai")
	}
	if _, err := g.Store.Disable(ref); err != nil {
		t.Fatal(err)
	}
	if g.AllowItem(mine) {
		t.Error("texto parado no buffer não sai depois de desligar")
	}
}
