package postgresql

import (
	"strings"
	"testing"
)

// psqlCommands divide um script do psql em comandos, como o psql os executa: linhas de comentário
// e vazias ficam de fora; meta-comando (\set, \echo) é uma linha; SQL vai até ";" ou "\gexec" no
// fim da linha. SQL sem terminador no fim do arquivo também volta (o psql o mandaria ao sair).
func psqlCommands(script string) []string {
	var out []string
	var cur []string
	for _, line := range strings.Split(script, "\n") {
		t := strings.TrimSpace(line)
		if len(cur) == 0 && (t == "" || strings.HasPrefix(t, "--")) {
			continue
		}
		if len(cur) == 0 && strings.HasPrefix(t, `\`) {
			out = append(out, t)
			continue
		}
		cur = append(cur, t)
		if strings.HasSuffix(t, ";") || strings.HasSuffix(t, `\gexec`) {
			out = append(out, strings.Join(cur, " "))
			cur = nil
		}
	}
	if len(cur) > 0 {
		out = append(out, strings.Join(cur, " "))
	}
	return out
}

// TestGrantScriptsCommandSequence pega script truncado, duplicado ou com sobra depois do fim (a
// VM recebeu um pedaço repetido depois do \echo final, e o psql falhou com "syntax error at or
// near ','"). Cada script precisa ter exatamente esta sequência de comandos, e nada depois.
func TestGrantScriptsCommandSequence(t *testing.T) {
	want := []string{
		`\set ON_ERROR_STOP on`,
		`SELECT format('DO $g$ BEGIN RAISE EXCEPTION %L; END $g$',`,
		`SELECT format('CREATE ROLE %I LOGIN', :'ADVISOR_LOGIN')`,
		`ALTER ROLE :"ADVISOR_LOGIN" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
		`GRANT pg_monitor TO :"ADVISOR_LOGIN";`,
		`GRANT CONNECT ON DATABASE :"ADVISOR_DATABASE" TO :"ADVISOR_LOGIN";`,
		`ALTER ROLE :"ADVISOR_LOGIN" SET default_transaction_read_only = on;`,
		`ALTER ROLE :"ADVISOR_LOGIN" SET statement_timeout = '15s';`,
		`ALTER ROLE :"ADVISOR_LOGIN" SET lock_timeout = '1s';`,
		`\echo 'OK: papel de monitoramento pronto`,
	}
	all, err := GrantScripts()
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range all {
		got := psqlCommands(g.Text)
		if len(got) != len(want) {
			t.Errorf("%s: %d comandos, esperados %d:\n%s", g.File, len(got), len(want), strings.Join(got, "\n"))
			continue
		}
		for i := range want {
			if !strings.HasPrefix(got[i], want[i]) {
				t.Errorf("%s: comando %d = %q, esperado começar com %q", g.File, i+1, got[i], want[i])
			}
			if i > 0 && i < len(want)-1 && strings.HasPrefix(got[i], `\`) {
				t.Errorf("%s: comando %d é meta-comando fora do lugar", g.File, i+1)
			}
		}
		for i, c := range got {
			if strings.HasPrefix(c, ",") || strings.HasPrefix(c, ")") {
				t.Errorf("%s: comando %d começa com %q (sobra de edição)", g.File, i+1, c[:1])
			}
		}
	}
}

func TestPsqlCommandsCatchesTrailingFragment(t *testing.T) {
	broken := "\\set ON_ERROR_STOP on\nSELECT 1;\n\\echo 'OK'\n,\n  'resto' || :'x')\n WHERE true \\gexec\n"
	got := psqlCommands(broken)
	if len(got) != 4 || !strings.HasPrefix(got[3], ",") {
		t.Fatalf("o divisor deveria expor o fragmento depois do \\echo: %q", got)
	}
}
