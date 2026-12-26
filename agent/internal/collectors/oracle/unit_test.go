package oracle

import (
	"errors"
	"net"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sijms/go-ora/v2/network"

	"advisor/agent/internal/logging"
)

func TestClassify(t *testing.T) {
	ora := func(n int) error { return &CollectError{Collector: "x", Err: &network.OracleError{ErrCode: n}} }
	cases := []struct {
		err  error
		code string
	}{
		{ora(1017), CodeAuthFailed}, {ora(28000), CodeAuthFailed}, {ora(942), CodePermissionDenied},
		{ora(1031), CodePermissionDenied}, {ora(1013), CodeTimeout}, {ora(12514), CodeConnection},
		{ora(12541), CodeConnection}, {ora(1034), CodeConnection}, {ora(904), CodeQuery},
		{&net.OpError{Op: "dial", Err: errors.New("refused")}, CodeConnection}, {errors.New("x"), CodeQuery},
	}
	for _, c := range cases {
		if got, msg := Classify(c.err); got != c.code || msg == "" {
			t.Errorf("%v: %s (%q), esperado %s", c.err, got, msg, c.code)
		}
	}
}

func TestRedactSQL(t *testing.T) {
	got := RedactSQL("ORA-01722: invalid number at WHERE cpf = '123.456' AND id = 42")
	if got != "ORA-01722: invalid number at WHERE cpf = ? AND id = ?" {
		t.Error(got)
	}
}

func TestParseVersionAndRelease(t *testing.T) {
	for raw, want := range map[string]string{"19.21.0.0.0": "Oracle 19c", "21.3.0.0.0": "Oracle 21c", "23.26.0.0.0": "Oracle 26ai", "23.5.0.24.07": "Oracle 23ai"} {
		v, err := ParseVersion(raw)
		if err != nil || ReleaseName(v) != want {
			t.Errorf("%s: %+v %v", raw, v, err)
		}
	}
	if _, err := ParseVersion("x"); err == nil {
		t.Error("versão inválida")
	}
	for raw, ok := range map[string]bool{"18.3.0.0.0": false, "19.3.0.0.0": true, "21.3.0.0.0": true, "23.5.0.0.0": false, "23.26.1.0.0": true} {
		v, _ := ParseVersion(raw)
		c := Capabilities{Version: v, AnyDictionary: true}
		if (len(c.Check()) == 0) != ok {
			t.Errorf("%s: %v", raw, c.Check())
		}
	}
}

func TestWaitClass(t *testing.T) {
	for in, want := range map[string]string{"User I/O": "buffer_io", "Application": "lock", "Concurrency": "latch", "Commit": "tran_log_io", "Network": "network_io", "Cluster": "other"} {
		if WaitClass(in) != want {
			t.Errorf("%s → %s", in, WaitClass(in))
		}
	}
}

// Somente leitura, sem packs pagos e sem o texto das consultas.
var (
	writeRe = regexp.MustCompile(`(?i)\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|execute|exec|begin|declare|call|lock|commit|rollback|analyze|audit|flashback|purge|rename|comment)\b`)
	textRe  = regexp.MustCompile(`(?i)\b(sql_text|sql_fulltext|sql_full_text|v\$sqltext\w*|v\$sql_bind\w*|v\$sql_plan\w*|bind_data|module|action|client_info|program|machine|osuser|username|terminal|job_action|program_name|program_owner|comments|additional_info|errors|output|destination|command_id|creator|client_id)\b`)
)

func TestScriptsAreReadOnlyAndHeaders(t *testing.T) {
	all, err := LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	slow := slices.DeleteFunc(slices.Clone(SlowCollectors), func(id string) bool { return id == CollectorBackups }) // não usa SQL
	want := append(append([]string{CollectorInstance, "oracle.permissions", "oracle.containers", CollectorQueryText, collectorStandbyLocal}, FastCollectors...), slow...)
	if len(all) != len(want) {
		t.Errorf("scripts: %d, esperados %d", len(all), len(want))
	}
	for _, id := range want {
		sc, ok := all[id]
		if !ok {
			t.Errorf("falta o script de %s", id)
			continue
		}
		if sc.MinMajor != MinSupportedMajor {
			t.Errorf("%s: versão mínima %d", id, sc.MinMajor)
		}
		body := regexp.MustCompile(`'[^']*'`).ReplaceAllString(stripComments(sc.Text), "''")
		views := regexp.MustCompile(`(?i)\b(v|gv)\$\w+`).ReplaceAllString(body, "view")
		if m := writeRe.FindString(views); m != "" {
			t.Errorf("%s: comando proibido %q", sc.File, m)
		}
		if id == CollectorQueryText { // só ele lê o texto, e só com autorização (D-25)
			body = strings.ReplaceAll(body, "sql_fulltext", "texto")
			body = strings.ReplaceAll(body, "sql_text", "texto")
		}
		if m := textRe.FindString(body); m != "" {
			t.Errorf("%s: não pode ler texto de consulta nem dado de identificação (%q)", sc.File, m)
		}
		up := strings.ToUpper(strings.TrimSpace(body))
		if !strings.HasPrefix(up, "SELECT") && !strings.HasPrefix(up, "WITH") {
			t.Errorf("%s: deve ser uma única consulta SELECT/WITH", sc.File)
		}
		if strings.Contains(body, ";") {
			t.Errorf("%s: sem ponto e vírgula (o driver manda o texto como um comando só)", sc.File)
		}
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

// Os scripts de usuário concedem exatamente as views que o coletor exige, e nada de privilégio alto.
func TestGrantScriptsMatchRequired(t *testing.T) {
	all, err := GrantScripts()
	if err != nil {
		t.Fatal(err)
	}
	var majors []int
	for _, g := range all {
		majors = append(majors, g.Major)
		body := stripComments(g.Text)
		list := regexp.MustCompile(`'(V_\$\w+|CDB_\w+)'`).FindAllStringSubmatch(body, -1)
		var granted []string
		for _, m := range list {
			granted = append(granted, m[1])
		}
		var want []string
		for _, p := range (Capabilities{}).RequiredPermissions() {
			want = append(want, p.View)
		}
		if strings.Join(granted, ",") != strings.Join(want, ",") {
			t.Errorf("%s: views %v, esperadas %v", g.File, granted, want)
		}
		for _, bad := range []string{"SELECT ANY", "SELECT_CATALOG_ROLE", "GRANT DBA", "' DBA'", "SYSDBA TO", "ANY TABLE", "EXECUTE ON", "UNLIMITED TABLESPACE", "RESOURCE"} {
			if strings.Contains(strings.ToUpper(body), bad) {
				t.Errorf("%s: privilégio proibido %q", g.File, bad)
			}
		}
		for _, must := range []string{"GRANT CREATE SESSION TO", "CONTAINER=ALL", "CONTAINER_DATA = ALL", "granted_role = 'DBA'", "C##"} {
			if !strings.Contains(body, must) {
				t.Errorf("%s: falta %q", g.File, must)
			}
		}
		// A senha nunca vem pela linha de comando (&2): o script a pede sem eco.
		if strings.Contains(body, "&2") || !strings.Contains(body, "HIDE") {
			t.Errorf("%s: a senha precisa vir do ACCEPT … HIDE, não de argumento", g.File)
		}
		if strings.Contains(body, "&") && !regexp.MustCompile(`^(?s)[^&]*(DEFINE ADVISOR_LOGIN = '&1'\s*ACCEPT ADVISOR_PASSWORD CHAR PROMPT '[^'&]*' HIDE[^&]*q'~&&ADVISOR_LOGIN~'[^&]*q'~&&ADVISOR_PASSWORD~'[^&]*)$`).MatchString(body) {
			t.Errorf("%s: & fora das variáveis de substituição esperadas", g.File)
		}
	}
	if len(majors) != 3 || majors[0] != 19 || majors[1] != 21 || majors[2] != 23 {
		t.Errorf("versões dos scripts: %v", majors)
	}
	if _, err := GrantScriptFor(18); err == nil {
		t.Error("18 não tem script")
	}
}

func TestTargetDSN(t *testing.T) {
	tg := Target{Host: "ora01", Service: "ORCLPDB1", User: "C##ADVISOR_MONITOR", Password: logging.NewSecret("s3nh@/x?#")}
	if err := tg.Validate(); err != nil {
		t.Fatal(err)
	}
	d := tg.dsn()
	if !strings.HasPrefix(d, "oracle://") || !strings.Contains(d, "ora01:1521/ORCLPDB1") || strings.Contains(strings.ToUpper(d), "TRACE") {
		t.Errorf("dsn: %s", strings.ReplaceAll(d, tg.Password.Reveal(), "***"))
	}
	tg.TLS = "verify-full"
	if !strings.Contains(tg.dsn(), "SSL VERIFY=true") || !strings.Contains(tg.dsn(), "SSL=true") {
		t.Errorf("tls: %s", strings.ReplaceAll(tg.dsn(), tg.Password.Reveal(), "***"))
	}
	for _, bad := range []Target{
		{Service: "s", User: "u", Password: logging.NewSecret("p")},
		{Host: "h", User: "u", Password: logging.NewSecret("p")},
		{Host: "h", Service: "s", Password: logging.NewSecret("p")},
		{Host: "h", Service: "s", User: "u"},
		{Host: "h", Service: "s", User: "u", Password: logging.NewSecret("p"), TLS: "talvez"},
	} {
		if bad.Validate() == nil {
			t.Errorf("deveria recusar %+v", bad)
		}
	}
	err := scrub(errors.New("falhou em "+d), tg.Password.Reveal())
	if strings.Contains(err.Error(), "s3nh@") || strings.Contains(err.Error(), pathEscape("s3nh@/x?#")) {
		t.Errorf("senha no erro: %s", err)
	}
}

func TestSysRatios(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	got := sysRatios(&sysTotals{at: t0, logical: 100, physical: 10, cpuCenti: 1000}, sysTotals{at: t0.Add(time.Minute), logical: 10100, physical: 510, cpuCenti: 1600}, 2)
	if len(got) != 2 || got[0].Value != 0.95 || got[1].Value != 0.05 {
		t.Errorf("%+v", got)
	}
	if len(sysRatios(&sysTotals{at: t0, logical: 100}, sysTotals{at: t0.Add(time.Minute), logical: 50}, 2)) != 1 {
		t.Error("contador zerado: sem acerto de cache (CPU 0 ainda vale)")
	}
}

func TestTablespacesOnlyPermanent(t *testing.T) {
	s, err := LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(s["oracle.tablespaces"].Text, "t.contents = 'PERMANENT'") {
		t.Fatal("tablespaces.sql precisa filtrar PERMANENT antes do ROW_NUMBER (sem TEMP e UNDO)")
	}
}

// Os mesmos casos do teste do contrato (packages/contracts/src/http/onboarding.test.ts): o service
// name entra num comando colado como root ou administrador.
func TestServiceNameAllowList(t *testing.T) {
	ok := []string{"FREE", "FREEPDB1", "vendas.empresa.com", "ORCL_CDB-1", "a"}
	bad := []string{"", " FREE", "FREE ", "a b", "FREE$", "C##X", "host/svc", "o'x", `o"x`, "1abc",
		"x;id", "x|id", "x&id", "x`id`", "$(id)", "x\nid", "x\rid", "x$env:PATH", "x@y", "x(1)", "x>y",
		"x<y", "x,y", "x\\y", "-x", ".x", strings.Repeat("a", 129)}
	for _, s := range ok {
		if tg := (Target{Host: "h", Service: s, User: "u", Password: logging.NewSecret("p")}); tg.Validate() != nil {
			t.Errorf("%q deveria valer", s)
		}
	}
	for _, s := range bad {
		if tg := (Target{Host: "h", Service: s, User: "u", Password: logging.NewSecret("p")}); tg.Validate() == nil {
			t.Errorf("%q deveria ser recusado", s)
		}
	}
}
