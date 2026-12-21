package licensing

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Caminhos relativos a agent/internal/licensing (diretório do teste).
const (
	agentRoot    = "../.."
	denylistPath = "../../scripts/licensing/denylist.txt"
)

// TestAgentScriptsDoNotUsePaidFeatures é a guarda de E09-24: falha se qualquer script do
// agente referenciar um objeto da lista negada.
func TestAgentScriptsDoNotUsePaidFeatures(t *testing.T) {
	rules, err := LoadDenylist(denylistPath)
	if err != nil {
		t.Fatalf("não foi possível ler a lista negada: %v", err)
	}
	roots := []string{
		filepath.Join(agentRoot, "scripts"),
		filepath.Join(agentRoot, "internal", "collectors"),
	}
	findings, files, err := Scan(roots, []string{filepath.Join(agentRoot, "scripts", "licensing")}, rules)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("guarda de licenciamento: %d regras, %d arquivos varridos", len(rules), files)
	for _, f := range findings {
		t.Errorf("objeto de recurso pago referenciado: %s", f)
	}
}

// TestDenylistKeepsMandatoryItems impede que alguém apague da lista os itens citados
// nominalmente em D-02 e no ROADMAP §3.2.
func TestDenylistKeepsMandatoryItems(t *testing.T) {
	rules, err := LoadDenylist(denylistPath)
	if err != nil {
		t.Fatal(err)
	}
	have := map[string]bool{}
	for _, r := range rules {
		have[r.Engine+" "+r.Pattern] = true
	}
	for _, want := range []string{
		"oracle DBA_HIST_*",
		"oracle V$ACTIVE_SESSION_HISTORY",
		"oracle V$SQL_MONITOR*",
		"oracle DBMS_SQLTUNE",
		"oracle DBMS_WORKLOAD_REPOSITORY",
	} {
		if !have[want] {
			t.Errorf("item obrigatório ausente da lista negada: %s", want)
		}
	}
}

const sampleDenylist = `
# comentário
oracle DBA_HIST_*                # Diagnostics Pack
oracle V$ACTIVE_SESSION_HISTORY  # Diagnostics Pack
oracle V$SQL_MONITOR*            # Tuning Pack
oracle DBMS_SQLTUNE              # Tuning Pack
sqlserver SYS.SOMETHING_PAID     # exemplo de regra só de SQL Server
`

func sampleRules(t *testing.T) []Rule {
	t.Helper()
	r, err := ParseDenylist(strings.NewReader(sampleDenylist))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func objects(fs []Finding) []string {
	var out []string
	for _, f := range fs {
		out = append(out, f.Object)
	}
	return out
}

func TestScanFindsDeniedObjects(t *testing.T) {
	sql := strings.Join([]string{
		// 1: prefixo, minúsculas
		"select snap_id from dba_hist_snapshot;",
		// 2: qualificado pelo schema
		"SELECT * FROM SYS.V$ACTIVE_SESSION_HISTORY a",
		// 3: prefixo com sufixo
		"from v$sql_monitor_binds",
		// 4: SQL dinâmico em literal
		"execute immediate 'begin dbms_sqltune.x; end;';",
		// 5: identificador entre aspas
		`select "DBA_HIST_SQLSTAT".x from dual`,
		// 6: permitido
		"select * from v$session",
	}, "\n")
	got := ScanText("agent/scripts/oracle/x.sql", sql, sampleRules(t))
	lines := map[int]bool{}
	for _, f := range got {
		lines[f.Line] = true
	}
	for _, l := range []int{1, 2, 3, 4, 5} {
		if !lines[l] {
			t.Errorf("linha %d deveria ser apontada; achados: %v", l, got)
		}
	}
	if lines[6] {
		t.Errorf("v$session é permitido: %v", got)
	}
}

func TestScanRespectsIdentifierBoundaries(t *testing.T) {
	r := sampleRules(t)
	allowed := []string{
		// outro objeto (regra GV$ é separada)
		"select * from gv$active_session_history_x",
		// DBA_HIST_ no meio de outro nome
		"select * from my_dba_hist_copy",
		// casa: prefixo V$SQL_MONITOR*
		"select * from v$sql_monitorx",
	}
	if got := ScanText("oracle/a.sql", allowed[0], r); len(got) != 0 {
		t.Errorf("falso positivo: %v", objects(got))
	}
	if got := ScanText("oracle/a.sql", allowed[1], r); len(got) != 0 {
		t.Errorf("falso positivo: %v", objects(got))
	}
	if got := ScanText("oracle/a.sql", allowed[2], r); len(got) != 1 {
		t.Errorf("prefixo deveria casar: %v", objects(got))
	}
}

func TestSQLCommentsAreIgnoredButOtherFilesAreNot(t *testing.T) {
	r := sampleRules(t)
	sql := "-- não usamos dba_hist_snapshot\n/* nem\n v$active_session_history */\nselect '--' from dual -- dba_hist_x\n"
	if got := ScanText("oracle/a.sql", sql, r); len(got) != 0 {
		t.Fatalf("comentário SQL não deveria contar: %v", got)
	}
	// Em Go, comentário conta (varredura conservadora).
	if got := ScanText("internal/collectors/oracle/a.go", "// dba_hist_snapshot\n", r); len(got) != 1 {
		t.Fatalf("comentário em .go deveria contar: %v", got)
	}
}

func TestEngineScoping(t *testing.T) {
	r := sampleRules(t)
	text := "select * from sys.something_paid"
	if got := ScanText("agent/scripts/oracle/a.sql", text, r); len(got) != 0 {
		t.Errorf("regra de SQL Server aplicada em script Oracle: %v", got)
	}
	if got := ScanText("agent/scripts/sqlserver/a.sql", text, r); len(got) != 1 {
		t.Errorf("regra de SQL Server não aplicada: %v", got)
	}
	// sem engine no caminho: todas as regras
	if got := ScanText("agent/scripts/comum/a.sql", text+"\nselect 1 from dba_hist_x", r); len(got) != 2 {
		t.Errorf("arquivo sem engine deveria usar todas as regras: %v", got)
	}
}

func TestScanWalksDirectoriesAndSkips(t *testing.T) {
	root := t.TempDir()
	write := func(rel, content string) {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("oracle/ok.sql", "select * from v$session;")
	write("oracle/ruim.sql", "select 1;\nselect * from dba_hist_sqlstat;")
	write("grants/oracle/grant.sql", "grant select on dba_hist_snapshot to advisor;")
	write("licensing/denylist.txt", "oracle DBA_HIST_*  # lista em si é pulada")
	write("oracle/notas.md", "dba_hist_snapshot em markdown não é script")

	got, files, err := Scan([]string{root, filepath.Join(root, "nao-existe")}, []string{filepath.Join(root, "licensing")}, sampleRules(t))
	if err != nil {
		t.Fatal(err)
	}
	if files != 3 {
		t.Errorf("esperava 3 arquivos varridos, foram %d", files)
	}
	if len(got) != 2 {
		t.Fatalf("esperava 2 achados (script e grant), veio %v", got)
	}
	if !strings.HasSuffix(got[1].File, "oracle/ruim.sql") || got[1].Line != 2 {
		t.Errorf("arquivo/linha errados: %v", got[1])
	}
}

func TestParseDenylistErrors(t *testing.T) {
	bad := []string{
		// vazia
		"",
		// sem motivo
		"oracle DBA_HIST_*",
		// engine
		"mysql X # engine desconhecida",
		// formato
		"oracle A B # campos demais",
		// curinga
		"oracle DBA*_HIST # * no meio",
	}
	for _, b := range bad {
		if _, err := ParseDenylist(strings.NewReader(b)); err == nil {
			t.Errorf("deveria recusar %q", b)
		}
	}
}

func TestStripSQLCommentsKeepsLines(t *testing.T) {
	in := "a -- x\n/* y\nz */ b\n'--' c"
	out := StripSQLComments(in)
	if strings.Count(out, "\n") != strings.Count(in, "\n") {
		t.Fatal("quebras de linha alteradas")
	}
	if strings.Contains(out, "x") || strings.Contains(out, "y") || strings.Contains(out, "z") {
		t.Fatalf("comentário mantido: %q", out)
	}
	if !strings.Contains(out, "'--' c") {
		t.Fatalf("literal alterado: %q", out)
	}
}
