package sqlserver

import (
	"strings"
	"testing"
)

func TestGrantBatches(t *testing.T) {
	all, err := GrantScripts()
	if err != nil || len(all) != 4 {
		t.Fatalf("scripts: %d %v", len(all), err)
	}
	for _, g := range all {
		b, err := GrantBatches(g.Text, "advisor_agent", "Senha-De-Teste_123")
		if err != nil {
			t.Fatalf("%s: %v", g.File, err)
		}
		if len(b) != 5 {
			t.Fatalf("%s: %d lotes", g.File, len(b))
		}
		if !strings.Contains(b[0], "CREATE LOGIN [advisor_agent] WITH PASSWORD = N'Senha-De-Teste_123'") ||
			!strings.Contains(b[0], "GRANT CONNECT ANY DATABASE TO [advisor_agent];") {
			t.Errorf("%s: primeiro lote:\n%s", g.File, b[0])
		}
		if b[1] != "USE msdb;" || !strings.Contains(b[2], "GRANT SELECT ON dbo.backupset TO [advisor_agent];") || b[3] != "USE master;" {
			t.Errorf("%s: lotes do msdb: %q", g.File, b[1:4])
		}
	}
	if b, err := GrantBatches(all[0].Text, `NT SERVICE\AdvisorAgent`, "x"); err != nil || !strings.Contains(b[2], `CREATE USER [NT SERVICE\AdvisorAgent] FOR LOGIN [NT SERVICE\AdvisorAgent];`) {
		t.Errorf("conta do serviço: %v", err)
	}
	for _, bad := range [][3]string{
		{"x", "a]b", "p"}, {"x", "a'b", "p"}, {"x", "", "p"}, {"x", "a", "p'q"}, {"x", "a", ""}, {"$(OUTRA)", "a", "p"},
	} {
		if _, err := GrantBatches(bad[0], bad[1], bad[2]); err == nil {
			t.Errorf("%q devia ser recusado", bad)
		}
	}
}
