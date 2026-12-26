package dbsetup

import (
	"strings"
	"testing"
)

func TestAddHBARule(t *testing.T) {
	rule := HBARule("advisor_agent")
	added := "# AI Database Advisor: login do agente, só deste servidor\n" + rule + "\n"
	cases := []struct{ name, in, want string }{
		{"antes da primeira regra de rede", "# host comentado\nlocal all all peer\nhost all all 127.0.0.1/32 ident\nhost all all ::1/128 ident\n",
			"# host comentado\nlocal all all peer\n" + added + "host all all 127.0.0.1/32 ident\nhost all all ::1/128 ident\n"},
		{"antes de hostssl e include", "local all all peer\n  hostssl all all all cert\ninclude outro.conf\n",
			"local all all peer\n" + added + "  hostssl all all all cert\ninclude outro.conf\n"},
		{"não corta regra em duas linhas", "local all \\\nhost peer\nhost all all all reject\n",
			"local all \\\nhost peer\n" + added + "host all all all reject\n"},
		{"sem regra de rede e sem fim de linha", "local all all peer", "local all all peer\n" + added},
		{"vazio", "", added},
	}
	for _, c := range cases {
		got, err := AddHBARule(c.in, rule)
		if err != nil || got != c.want {
			t.Errorf("%s: %v\n%q\nesperado\n%q", c.name, err, got, c.want)
		}
	}
	for _, in := range []string{"# Overwritten by Patroni!\nhost all all all md5\n", "local all all \\"} {
		if _, err := AddHBARule(in, rule); err == nil {
			t.Errorf("aceitou %q", in)
		}
	}
	if strings.Contains(rule, " all ") || !strings.Contains(rule, "127.0.0.1/32") {
		t.Errorf("regra larga demais: %q", rule)
	}
}
