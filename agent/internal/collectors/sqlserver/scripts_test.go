package sqlserver

import (
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"advisor/agent/internal/licensing"
)

var wantCollectors = []string{
	"sqlserver.backups", "sqlserver.blocking", "sqlserver.database_size", "sqlserver.databases", "sqlserver.deadlocks", "sqlserver.instance",
	"sqlserver.locks", "sqlserver.missing_indexes", "sqlserver.performance", "sqlserver.permissions", "sqlserver.query_stats", "sqlserver.query_store",
	"sqlserver.query_text",
	"sqlserver.sessions", "sqlserver.system", "sqlserver.transaction_log", "sqlserver.volumes", "sqlserver.waits",
}

func TestScriptsHaveHeaders(t *testing.T) {
	s, err := LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for id, sc := range s {
		got = append(got, id)
		if sc.MinMajor != MinSupportedMajor || sc.MinMinor != 0 {
			t.Errorf("%s: versão mínima %d.%d, esperada %d.0 (P-27 provisório)", sc.File, sc.MinMajor, sc.MinMinor, MinSupportedMajor)
		}
		if !sc.Supports(17, 0) || sc.Supports(13, 0) {
			t.Errorf("%s: Supports errado", sc.File)
		}
	}
	sort.Strings(got)
	if !slices.Equal(got, wantCollectors) {
		t.Fatalf("scripts: %v\nesperados: %v", got, wantCollectors)
	}
	if s["sqlserver.query_store"].Scope != ScopeDatabase || s["sqlserver.sessions"].Scope != ScopeInstance {
		t.Error("escopos errados")
	}
	for _, id := range append(append([]string{}, FastCollectors...), SlowCollectors...) {
		if _, ok := s[id]; !ok {
			t.Errorf("coletor %s sem script", id)
		}
	}
}

func TestParseScriptRejectsBadHeader(t *testing.T) {
	cases := map[string]string{
		"sem cabeçalho":  "SELECT 1;",
		"versão ruim":    "-- coletor: sqlserver.x\n-- versao_minima: dois\n-- escopo: instancia\n-- permissoes: x\n-- descricao: y\nSELECT 1;",
		"escopo ruim":    "-- coletor: sqlserver.x\n-- versao_minima: 14.0\n-- escopo: tudo\n-- permissoes: x\n-- descricao: y\nSELECT 1;",
		"coletor alheio": "-- coletor: oracle.x\n-- versao_minima: 14.0\n-- escopo: instancia\n-- permissoes: x\n-- descricao: y\nSELECT 1;",
	}
	for name, text := range cases {
		if _, err := ParseScript("x.sql", text); err == nil {
			t.Errorf("%s: deveria falhar", name)
		}
	}
}

var (
	literalRe   = regexp.MustCompile(`'(?:[^']|'')*'`)
	bracketRe   = regexp.MustCompile(`\[[^\]]*\]`)
	forbiddenRe = regexp.MustCompile(`(?i)\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|DBCC|BACKUP|RESTORE|KILL|SHUTDOWN|RECONFIGURE|USE|INTO|SET|BEGIN|COMMIT|ROLLBACK|WAITFOR|OPENROWSET|OPENQUERY|OPENDATASOURCE|SP_[A-Z0-9_]+|XP_[A-Z0-9_]+)\b`)
)

// TestCollectorScriptsAreReadOnly: os scripts de coleta são uma única consulta SELECT (ou WITH …
// SELECT), sem nenhum comando que escreva, altere configuração, execute procedimento ou troque
// de banco. Comentários e literais de texto não contam.
func TestCollectorScriptsAreReadOnly(t *testing.T) {
	s, err := LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	for _, sc := range s {
		code := licensing.StripSQLComments(sc.Text)
		code = literalRe.ReplaceAllString(code, "''")
		code = bracketRe.ReplaceAllString(code, "[]")
		if m := forbiddenRe.FindString(code); m != "" {
			t.Errorf("%s: comando proibido em script de coleta: %s", sc.File, m)
		}
		trimmed := strings.ToUpper(strings.TrimSpace(code))
		if !strings.HasPrefix(trimmed, "SELECT") && !strings.HasPrefix(trimmed, "WITH") {
			t.Errorf("%s: deve começar com SELECT ou WITH", sc.File)
		}
		if n := strings.Count(strings.TrimRight(strings.TrimSpace(code), ";"), ";"); n > 0 {
			t.Errorf("%s: mais de um comando (%d ';' no meio)", sc.File, n)
		}
		if strings.Contains(strings.ToUpper(code), "QUERY_STORE =") || strings.Contains(strings.ToUpper(code), "QUERY_STORE=") {
			t.Errorf("%s: o agente nunca altera o Query Store", sc.File)
		}
	}
}

func TestForbiddenDetectorCatchesWrites(t *testing.T) {
	for _, bad := range []string{"ALTER DATABASE x SET QUERY_STORE = ON", "EXEC sp_configure", "select * into #t from x", "USE app", "DBCC SQLPERF"} {
		if forbiddenRe.FindString(bad) == "" {
			t.Errorf("detector deixou passar: %s", bad)
		}
	}
	if m := forbiddenRe.FindString("SELECT product_update_level, 'ALTER' AS x"); m != "" && m != "ALTER" {
		t.Errorf("falso positivo: %s", m)
	}
}

var grantRe = regexp.MustCompile(`(?m)^GRANT (.+) TO \[\$\(ADVISOR_LOGIN\)\];`)

// TestGrantScriptsMatchRequired: o script de usuário de cada versão concede exatamente o que o
// coletor exige (RequiredPermissions), e há script para todas as versões suportadas.
func TestGrantScriptsMatchRequired(t *testing.T) {
	all, err := GrantScripts()
	if err != nil {
		t.Fatal(err)
	}
	var majors []int
	for _, g := range all {
		majors = append(majors, g.Major)
		var granted []string
		for _, m := range grantRe.FindAllStringSubmatch(g.Text, -1) {
			granted = append(granted, m[1])
		}
		var want []string
		for _, p := range RequiredPermissions(g.Major) {
			want = append(want, p.Name)
		}
		want = append(want, "SELECT ON dbo.backupset") // no msdb, opcional (sqlserver.backups)
		if i := strings.Index(g.Text, "\nUSE msdb;"); i < 0 || i > strings.Index(g.Text, "GRANT SELECT ON dbo.backupset") {
			t.Errorf("%s: a leitura de backupset deve ser concedida dentro do msdb", g.File)
		}
		sort.Strings(granted)
		sort.Strings(want)
		if !slices.Equal(granted, want) {
			t.Errorf("%s: concede %v, o coletor exige %v", g.File, granted, want)
		}
		if strings.Contains(strings.ToUpper(g.Text), "SYSADMIN") && !strings.Contains(g.Text, "não é sysadmin") {
			t.Errorf("%s: não pode conceder sysadmin", g.File)
		}
		if !strings.Contains(g.Text, "$(ADVISOR_PASSWORD)") {
			t.Errorf("%s: a senha deve vir de variável do sqlcmd, nunca fixa", g.File)
		}
		if !strings.Contains(g.File, ProductName(g.Major)[len("SQL Server "):]) {
			t.Errorf("%s: nome do arquivo não bate com a versão %d", g.File, g.Major)
		}
	}
	if !slices.Equal(majors, []int{14, 15, 16, 17}) {
		t.Fatalf("versões com script: %v", majors)
	}
	if g, err := GrantScriptFor(18); err != nil || g.Major != 17 {
		t.Errorf("versão mais nova deveria usar o script mais novo: %v %v", g.Major, err)
	}
	if _, err := GrantScriptFor(13); err == nil {
		t.Error("versão sem suporte não deveria ter script")
	}
}
