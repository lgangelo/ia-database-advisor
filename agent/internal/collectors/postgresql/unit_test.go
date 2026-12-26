package postgresql

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"regexp"
	"slices"
	"strings"
	"testing"

	"advisor/agent/internal/logging"
)

type stateErr string

func (e stateErr) Error() string    { return "pg: " + string(e) }
func (e stateErr) SQLState() string { return string(e) }

func TestClassify(t *testing.T) {
	cases := []struct {
		err  error
		code string
	}{
		{stateErr("28P01"), CodeAuthFailed},
		{stateErr("28000"), CodeAuthFailed},
		{&CollectError{Collector: "x", Err: stateErr("42501")}, CodePermissionDenied},
		{stateErr("57014"), CodeTimeout},
		{stateErr("08006"), CodeConnection},
		{stateErr("53300"), CodeConnection},
		{stateErr("42P01"), CodeQuery},
		{context.DeadlineExceeded, CodeTimeout},
		{&net.OpError{Op: "dial", Err: errors.New("refused")}, CodeConnection},
		{errors.New("qualquer"), CodeQuery},
	}
	for _, c := range cases {
		if got, msg := Classify(c.err); got != c.code || msg == "" {
			t.Errorf("%v: %s (%q), esperado %s", c.err, got, msg, c.code)
		}
	}
}

func TestRedactSQL(t *testing.T) {
	cases := map[string]string{
		"SELECT * FROM clientes WHERE cpf = '123.456.789-00' AND id = 42":    "SELECT * FROM clientes WHERE cpf = ? AND id = ?",
		"UPDATE t SET nome = E'O\\'Brien', obs = 'it''s' WHERE t1.x = 3.5e2": "UPDATE t SET nome = ?, obs = ? WHERE t1.x = ?",
		"DO $f$ BEGIN PERFORM 'segredo'; END $f$; SELECT $1":                 "DO ?; SELECT $?",
		"SELECT $$texto$$ || 'a'":                                            "SELECT ? || ?",
		"duplicate key value violates unique constraint \"t_pkey\"":          "duplicate key value violates unique constraint \"t_pkey\"",
	}
	for in, want := range cases {
		if got := RedactSQL(in); got != want {
			t.Errorf("RedactSQL(%q) = %q, esperado %q", in, got, want)
		}
	}
	e := &CollectError{Collector: "postgresql.locks", Err: errors.New("erro perto de 'senha123'")}
	if strings.Contains(e.Error(), "senha123") {
		t.Errorf("CollectError não mascarou o literal: %s", e)
	}
}

func TestNormalizeHelpers(t *testing.T) {
	if _, ok := cacheHitRatio(nil, cacheTotals{1, 1}); ok {
		t.Error("sem anterior não há proporção")
	}
	if _, ok := cacheHitRatio(&cacheTotals{100, 10}, cacheTotals{50, 5}); ok {
		t.Error("contadores zerados: pular o intervalo")
	}
	if _, ok := cacheHitRatio(&cacheTotals{100, 10}, cacheTotals{100, 10}); ok {
		t.Error("sem leitura no intervalo: nada")
	}
	if r, ok := cacheHitRatio(&cacheTotals{0, 0}, cacheTotals{3, 1}); !ok || r != 0.75 {
		t.Errorf("proporção %v", r)
	}
	// Reset do pg_stat_statements: vale o acumulado atual.
	got := statementAverages(map[string]stmtTotals{"a": {100, 1000}}, map[string]stmtTotals{"a": {10, 50}, "b": {4, 8}})
	if len(got) != 2 || got[0].Value != 5 || got[1].Value != 2 {
		t.Errorf("médias depois do reset: %+v", got)
	}
	if _, err := normSessions([]Row{{"database": "x"}}); err == nil {
		t.Error("coluna ausente deveria ser erro")
	}
}

func TestQuoteIdent(t *testing.T) {
	if QuoteIdent(`a"b`) != `"a""b"` {
		t.Error(QuoteIdent(`a"b`))
	}
}

func TestParseVersionNum(t *testing.T) {
	v, err := ParseVersionNum(170002, "17.2")
	if err != nil || v.Major != 17 || v.Minor != 2 {
		t.Errorf("%+v %v", v, err)
	}
	if _, err := ParseVersionNum(90624, "9.6.24"); err == nil {
		t.Error("9.6 deveria ser recusado pelo formato")
	}
}

// Somente leitura: nenhum comando que escreva, mude configuração ou leia o texto das queries.
var (
	writeRe = regexp.MustCompile(`(?i)\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|copy|vacuum|analyze|cluster|reindex|refresh|lock|call|do|set|reset|listen|notify|prepare|execute|comment|security|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_stat_reset\w*|pg_stat_statements_reset|set_config|lo_\w+|pg_read_file|pg_read_binary_file|pg_ls_dir|dblink\w*)\b`)
	queryRe = regexp.MustCompile(`(?i)\b\w*\.?query\b|pg_stat_statements\s*\(\s*(true)?\s*\)`)
)

func TestScriptsAreReadOnlyAndHeaders(t *testing.T) {
	all, err := LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	slow := slices.DeleteFunc(slices.Clone(SlowCollectors), func(id string) bool { return id == CollectorBackups }) // não usa SQL
	want := append(append([]string{CollectorInstance, CollectorBlocking, CollectorQueryText, "postgresql.databases"}, FastCollectors...), slow...)
	if len(all) != len(want) {
		t.Errorf("scripts: %d, esperados %d", len(all), len(want))
	}
	for _, id := range want {
		sc, ok := all[id]
		if !ok {
			t.Errorf("falta o script de %s", id)
			continue
		}
		if sc.MinMajor != MinSupportedMajor || !sc.Supports(17, 0) || sc.Supports(14, 0) {
			t.Errorf("%s: versão mínima %d", id, sc.MinMajor)
		}
		body := regexp.MustCompile(`'[^']*'`).ReplaceAllString(stripComments(sc.Text), "''")
		if m := writeRe.FindString(body); m != "" {
			t.Errorf("%s: comando proibido %q", sc.File, m)
		}
		if m := queryRe.FindString(body); m != "" && id != CollectorQueryText { // só ele lê, e só com autorização (D-25)
			t.Errorf("%s: não pode ler o texto das queries (%q)", sc.File, m)
		}
		if !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(body)), "SELECT") && !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(body)), "WITH") {
			t.Errorf("%s: deve ser uma única consulta SELECT/WITH", sc.File)
		}
		if strings.Count(strings.TrimRight(strings.TrimSpace(body), ";"), ";") > 0 {
			t.Errorf("%s: mais de um comando", sc.File)
		}
	}
	if !strings.Contains(all["postgresql.statements"].Text, "pg_stat_statements(false)") {
		t.Error("statements.sql deve chamar pg_stat_statements(false)")
	}
}

func stripComments(s string) string {
	var b strings.Builder
	for _, line := range strings.Split(s, "\n") {
		if i := strings.Index(line, "--"); i >= 0 {
			line = line[:i]
		}
		b.WriteString(line + "\n")
	}
	return b.String()
}

// Os scripts de usuário concedem exatamente o que o coletor exige, e nada de privilégio alto.
func TestGrantScriptsMatchRequired(t *testing.T) {
	all, err := GrantScripts()
	if err != nil {
		t.Fatal(err)
	}
	var majors []int
	for _, g := range all {
		majors = append(majors, g.Major)
		body := stripComments(g.Text)
		for _, p := range (Capabilities{}).RequiredPermissions() {
			if !strings.Contains(body, "GRANT "+p.Name+" TO :\"ADVISOR_LOGIN\";") {
				t.Errorf("%s: falta GRANT %s", g.File, p.Name)
			}
		}
		grants := regexp.MustCompile(`(?m)^GRANT (\S+)`).FindAllStringSubmatch(body, -1)
		for _, m := range grants {
			if m[1] != "pg_monitor" && m[1] != "CONNECT" {
				t.Errorf("%s: GRANT inesperado %s", g.File, m[1])
			}
		}
		for _, bad := range []string{" SUPERUSER", " CREATEDB", " CREATEROLE", " REPLICATION", " BYPASSRLS", "CREATE EXTENSION", "pg_write_server_files", "pg_read_server_files", "pg_execute_server_program"} {
			if regexp.MustCompile(`[^O]` + regexp.QuoteMeta(bad)).MatchString(body) {
				t.Errorf("%s: privilégio proibido %q", g.File, bad)
			}
		}
		if !strings.Contains(body, "default_transaction_read_only = on") || !strings.Contains(body, "AND rolsuper") {
			t.Errorf("%s: falta somente leitura ou a trava do superusuário", g.File)
		}
	}
	if len(majors) != 5 || majors[0] != 15 || majors[4] != 19 {
		t.Errorf("versões dos scripts: %v", majors)
	}
	if g, err := GrantScriptFor(20); err != nil || g.Major != 19 {
		t.Errorf("versão nova: %+v %v", g, err)
	}
	if _, err := GrantScriptFor(14); err == nil {
		t.Error("14 não tem script")
	}
}

func TestTargetConfig(t *testing.T) {
	tg := Target{Host: "db01", User: "advisor_monitor", Password: logging.NewSecret("s3nh@ ' \\ x"), Database: "advisor_dev"}
	if err := tg.Validate(); err != nil {
		t.Fatal(err)
	}
	cfg, err := tg.config()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Host != "db01" || cfg.Port != 5432 || cfg.Database != "advisor_dev" || cfg.User != "advisor_monitor" || cfg.Password != "s3nh@ ' \\ x" {
		t.Errorf("config: %s %d %s %s", cfg.Host, cfg.Port, cfg.Database, cfg.User)
	}
	if cfg.RuntimeParams["default_transaction_read_only"] != "on" || cfg.RuntimeParams["application_name"] != "advisor-agent" {
		t.Errorf("parâmetros: %v", cfg.RuntimeParams)
	}
	for _, bad := range []Target{
		{User: "u", Password: logging.NewSecret("p")},
		{Host: "h", Password: logging.NewSecret("p")},
		{Host: "h", User: "u"},
		{Host: "h", User: "u", Password: logging.NewSecret("p"), SSLMode: "talvez"},
		{Host: "h x", User: "u", Password: logging.NewSecret("p")},
	} {
		if bad.Validate() == nil {
			t.Errorf("deveria recusar %+v", bad)
		}
	}
	err = scrub(errors.New("falhou com s3nh@ ' \\ x"), tg.Password.Reveal())
	if strings.Contains(err.Error(), "s3nh@") {
		t.Error("senha no erro")
	}
}

type addrConn struct {
	net.Conn
	local, remote net.Addr
}

func (c addrConn) LocalAddr() net.Addr  { return c.local }
func (c addrConn) RemoteAddr() net.Addr { return c.remote }

func TestPlainOverNetwork(t *testing.T) {
	tcp := func(ip string) net.Addr { return &net.TCPAddr{IP: net.ParseIP(ip), Port: 5432} }
	remote := addrConn{local: tcp("192.0.2.10"), remote: tcp("192.0.2.20")}
	cases := []struct {
		name string
		conn net.Conn
		want bool
	}{
		{"outro servidor, sem TLS", remote, true},
		{"outro servidor, com TLS", tls.Client(remote, &tls.Config{ServerName: "x"}), false},
		{"127.0.0.1", addrConn{local: tcp("127.0.0.1"), remote: tcp("127.0.0.1")}, false},
		{"::1", addrConn{local: tcp("::1"), remote: tcp("::1")}, false},
		{"endereço desta máquina", addrConn{local: tcp("192.0.2.10"), remote: tcp("192.0.2.10")}, false},
		{"socket local", addrConn{local: &net.UnixAddr{}, remote: &net.UnixAddr{Name: "/run/x"}}, false},
	}
	for _, c := range cases {
		if got := plainOverNetwork(c.conn); got != c.want {
			t.Errorf("%s: %v, esperado %v", c.name, got, c.want)
		}
	}
	if w := (Capabilities{Unencrypted: true, PgssSchema: "public", Version: Version{Major: 17}}).Warnings(); len(w) != 1 || !strings.Contains(w[0], "sem criptografia") {
		t.Errorf("aviso de conexão sem criptografia: %q", w)
	}
}
