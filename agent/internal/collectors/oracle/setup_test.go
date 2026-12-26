package oracle

import (
	"strings"
	"testing"

	"advisor/agent/internal/logging"
)

func TestGrantBlock(t *testing.T) {
	all, err := GrantScripts()
	if err != nil || len(all) != 3 {
		t.Fatalf("scripts: %d %v", len(all), err)
	}
	for _, g := range all {
		b, err := GrantBlock(g.Text, "C##ADVISOR_AGENT", "Senha-De-Teste_123")
		if err != nil {
			t.Fatalf("%s: %v", g.File, err)
		}
		if !strings.HasPrefix(b, "DECLARE\n") || !strings.HasSuffix(b, "\nEND;") ||
			!strings.Contains(b, "UPPER(q'~C##ADVISOR_AGENT~')") || !strings.Contains(b, "q'~Senha-De-Teste_123~'") {
			t.Errorf("%s: bloco inesperado:\n%s", g.File, b)
		}
		for _, sqlplus := range []string{"ACCEPT", "UNDEFINE", "WHENEVER", "\n/"} {
			if strings.Contains(b, sqlplus) {
				t.Errorf("%s: comando do SQL*Plus no bloco: %q", g.File, sqlplus)
			}
		}
	}
	for _, bad := range [][3]string{
		{all[0].Text, "c##minusculo", "p"}, {all[0].Text, "A B", "p"}, {all[0].Text, "A", `p"q`},
		{all[0].Text, "A", "p~q"}, {all[0].Text, "A", ""}, {"sem bloco", "A", "p"},
	} {
		if _, err := GrantBlock(bad[0], bad[1], bad[2]); err == nil {
			t.Errorf("usuário %q e senha %q deviam ser recusados", bad[1], bad[2])
		}
	}
}

func TestAdminDSN(t *testing.T) {
	tg := Target{Host: "ora01", Service: "ORCLCDB", User: "SYS", Password: logging.NewSecret("x")}
	if d := strings.ToUpper(tg.dsn()); strings.Contains(d, "DBA PRIVILEGE") || strings.Contains(d, "ENCRYPTION") {
		t.Errorf("a coleta não usa opções administrativas: %s", d)
	}
	tg.SYSDBA, tg.NativeEncryption = true, true
	if d := strings.ToUpper(tg.dsn()); !strings.Contains(d, "SYSDBA") || !strings.Contains(d, "REQUIRED") {
		t.Errorf("dsn administrativo: %s", d)
	}
}
