package oracle_test

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/oracle/oracletest"
	"advisor/agent/internal/payload"
)

const ref = "0193f6c2-7a1b-7c3d-8e4f-0000000000c1"

func newCollector(t *testing.T, fixture string, logs *bytes.Buffer) (*oracle.Collector, *oracletest.Replay) {
	t.Helper()
	r, err := oracletest.Load("testdata/" + fixture)
	if err != nil {
		t.Fatal(err)
	}
	if logs == nil {
		logs = &bytes.Buffer{}
	}
	clock := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	now := func() time.Time { clock = clock.Add(30 * time.Second); return clock }
	c, err := oracle.New(oracle.Options{InstanceRef: ref, Querier: r, Log: slog.New(slog.NewTextHandler(logs, nil)), Now: now})
	if err != nil {
		t.Fatal(err)
	}
	return c, r
}

func find(t *testing.T, items []payload.TelemetryItem, collector, metric string, labels map[string]string) float64 {
	t.Helper()
	for _, it := range items {
		if it.Collector != collector {
			continue
		}
		for _, s := range it.Metrics {
			if s.Name == metric && sameLabels(s.Labels, labels) {
				return s.Value
			}
		}
	}
	t.Fatalf("%s/%s %v não encontrado", collector, metric, labels)
	return 0
}

func has(items []payload.TelemetryItem, collector, metric string, labels map[string]string) bool {
	for _, it := range items {
		for _, s := range it.Metrics {
			if it.Collector == collector && s.Name == metric && sameLabels(s.Labels, labels) {
				return true
			}
		}
	}
	return false
}

func sameLabels(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range b {
		if a[k] != v {
			return false
		}
	}
	return true
}

func assertCatalog(t *testing.T, items []payload.TelemetryItem) {
	t.Helper()
	for _, it := range items {
		for _, s := range it.Metrics {
			if p := oracle.ValidateSample(s); len(p) > 0 {
				t.Errorf("%s: amostra fora do catálogo %+v: %v", it.Collector, s, p)
			}
		}
		if p := oracle.ValidateCardinality(it.Metrics); len(p) > 0 {
			t.Errorf("%s: %v", it.Collector, p)
		}
	}
}

func statuses(c *oracle.Collector) map[string]oracle.Status {
	out := map[string]oracle.Status{}
	for _, s := range c.Statuses() {
		out[s.Collector] = s
	}
	return out
}

func db(name string) map[string]string { return map[string]string{"database": name} }

func TestCollect26aiCDB(t *testing.T) {
	c, _ := newCollector(t, "oracle26ai_cdb_ok.json", nil)
	ctx := context.Background()
	first := c.CollectFast(ctx)
	c.CollectSlow(ctx)
	second := append(c.CollectFast(ctx), c.CollectSlow(ctx)...)
	assertCatalog(t, append(first, second...))
	if got := find(t, first, "oracle.instance", "db_up", nil); got != 1 {
		t.Errorf("db_up = %v", got)
	}
	checks := []struct {
		collector, metric string
		labels            map[string]string
		want              float64
	}{
		{"oracle.sessions", "db_active_sessions", db("FREEPDB1"), 2},
		{"oracle.sessions", "db_active_sessions", db("CDB$ROOT"), 1},
		{"oracle.sessions", "db_connections_total", nil, 8},
		{"oracle.sessions", "db_connections_max", nil, 472},
		{"oracle.locks", "db_blocked_sessions", db("FREEPDB1"), 1},
		{"oracle.locks", "db_blocked_sessions", db("CDB$ROOT"), 0},
		{"oracle.waits", "db_wait_duration_ms", map[string]string{"wait_class": "buffer_io"}, 5000},
		{"oracle.waits", "db_wait_duration_ms", map[string]string{"wait_class": "lock"}, 1200},
		{"oracle.waits", "db_wait_duration_ms", map[string]string{"wait_class": "tran_log_io"}, 700},
		{"oracle.waits", "db_wait_duration_ms", map[string]string{"wait_class": "other"}, 30},
		{"oracle.sysstat", "db_deadlocks_total", nil, 4},
		{"oracle.sysstat", "db_cache_hit_ratio", nil, 0.95}, // 1 − 500/10000
		{"oracle.con_sysstat", "db_transactions_total", db("FREEPDB1"), 900},
		{"oracle.database_size", "db_database_size_bytes", db("FREEPDB1"), 1073741824},
		{"oracle.tablespaces", "db_tablespace_used_ratio", map[string]string{"database": "FREEPDB1", "tablespace": "USERS", "contents": "permanent"}, 0.125},
		{"oracle.statements", "db_query_duration_ms", db("FREEPDB1"), 10},
		{"oracle.query_stats", "db_statement_cpu_ms", map[string]string{"database": "FREEPDB1", "query_id": "7h35uxf5uhmm1"}, 30},
		{"oracle.query_stats", "db_statement_duration_ms", map[string]string{"database": "FREEPDB1", "query_id": "7h35uxf5uhmm1"}, 50},
	}
	for _, x := range checks {
		if got := find(t, second, x.collector, x.metric, x.labels); got < x.want-1e-9 || got > x.want+1e-9 {
			t.Errorf("%s %v = %v, esperado %v", x.metric, x.labels, got, x.want)
		}
	}
	if got := find(t, second, "oracle.sysstat", "db_cpu_usage_ratio", nil); got <= 0 || got > 1 {
		t.Errorf("cpu: %v", got)
	}
	if has(first, "oracle.sysstat", "db_cache_hit_ratio", nil) {
		t.Error("primeira leitura não tem intervalo para o acerto de cache")
	}
	for id, s := range statuses(c) {
		if id == oracle.CollectorBackups { // sem rotina cadastrada: desligado, com o motivo
			if s.State != oracle.StateDisabled || s.ErrorCode != collect.CodeBackupNotConfigured {
				t.Errorf("backup: %+v", s)
			}
			continue
		}
		if s.State != oracle.StateOK {
			t.Errorf("%s: %s %s %s", id, s.State, s.ErrorCode, s.ErrorMessage)
		}
	}
}

func TestCollect19cNonCDB(t *testing.T) {
	c, _ := newCollector(t, "oracle19c_noncdb_ok.json", nil)
	ctx := context.Background()
	items := append(c.CollectFast(ctx), c.CollectSlow(ctx)...)
	assertCatalog(t, items)
	if got := find(t, items, "oracle.locks", "db_blocked_sessions", db("ORCL")); got != 0 {
		t.Errorf("sem lock deveria ser 0: %v", got)
	}
	if got := find(t, items, "oracle.tablespaces", "db_tablespace_used_ratio", map[string]string{"database": "ORCL", "tablespace": "USERS", "contents": "permanent"}); got != 0.91 {
		t.Errorf("tablespace: %v", got)
	}
	if caps := c.Capabilities(); caps.CDB || oracle.ReleaseName(caps.Version) != "Oracle 19c" || len(caps.Warnings()) != 0 {
		t.Errorf("caps: %+v %v", caps, caps.Warnings())
	}
}

func TestRACRefused(t *testing.T) {
	var logs bytes.Buffer
	c, r := newCollector(t, "oracle19c_rac.json", &logs)
	items := c.CollectFast(context.Background())
	if len(items) != 1 || find(t, items, "oracle.instance", "db_collector_up", nil) != 0 {
		t.Fatalf("RAC não deveria coletar: %+v", items)
	}
	st := statuses(c)
	if st["oracle.instance"].ErrorCode != oracle.CodeUnsupportedRAC || !strings.Contains(st["oracle.instance"].ErrorMessage, "RAC") {
		t.Errorf("estado: %+v", st["oracle.instance"])
	}
	if st["oracle.sessions"].State != oracle.StateDisabled || r.Calls("oracle.sessions") != 0 {
		t.Errorf("coletores deveriam ficar desligados: %+v", st["oracle.sessions"])
	}
	if c.CollectSlow(context.Background()) != nil {
		t.Error("RAC: nada no ciclo lento")
	}
}

func TestOld23aiRefused(t *testing.T) {
	c, _ := newCollector(t, "oracle23ai_old.json", nil)
	c.CollectFast(context.Background())
	st := statuses(c)["oracle.instance"]
	if st.ErrorCode != oracle.CodeUnsupportedVersion || !strings.Contains(st.ErrorMessage, "23.26") {
		t.Errorf("estado: %+v", st)
	}
}

func TestMissingGrantsPerCollector(t *testing.T) {
	c, r := newCollector(t, "oracle21c_missing_grants.json", nil)
	ctx := context.Background()
	items := append(c.CollectFast(ctx), c.CollectSlow(ctx)...)
	assertCatalog(t, items)
	st := statuses(c)
	for _, id := range []string{"oracle.locks", "oracle.tablespaces", "oracle.statements", "oracle.query_stats"} {
		if st[id].State != oracle.StateError || st[id].ErrorCode != oracle.CodePermissionDenied || r.Calls(id) != 0 {
			t.Errorf("%s: %+v (consultas %d)", id, st[id], r.Calls(id))
		}
	}
	// A tela do app mostra a mensagem como veio: ela traz o GRANT exato.
	if m := st["oracle.locks"].ErrorMessage; m != "faltam permissões; rode como SYSDBA no CDB$ROOT: GRANT SELECT ON SYS.V_$LOCK TO \"ADVISOR\" CONTAINER=ALL;" {
		t.Errorf("mensagem: %q", m)
	}
	if st["oracle.sessions"].State != oracle.StateOK {
		t.Errorf("sessions: %+v", st["oracle.sessions"])
	}
	caps := c.Capabilities()
	grants := oracle.GrantStatements(caps.Login, caps.MissingPermissions(), caps.CDB)
	// 4 obrigatórias e as 9 opcionais (backup, banco de reserva e rotinas).
	if len(grants) != 13 || grants[0] != `GRANT SELECT ON SYS.V_$LOCK TO "ADVISOR" CONTAINER=ALL;` {
		t.Errorf("grants: %v", grants)
	}
	if w := strings.Join(caps.Warnings(), " "); !strings.Contains(w, "conectado numa PDB (XEPDB1)") {
		t.Errorf("avisos: %s", w)
	}
}

func TestNoDictionary(t *testing.T) {
	c, r := newCollector(t, "oracle_no_dictionary.json", nil)
	items := c.CollectFast(context.Background())
	if find(t, items, "oracle.instance", "db_up", nil) != 1 || r.Calls("oracle.instance") != 0 {
		t.Errorf("sem dicionário: conecta (db_up=1) e não consulta V$INSTANCE")
	}
	if st := statuses(c)["oracle.instance"]; st.ErrorCode != oracle.CodePermissionDenied || !strings.Contains(st.ErrorMessage, "SYS.V_$INSTANCE") {
		t.Errorf("estado: %+v", st)
	}
}

func TestUnreachableAndAuth(t *testing.T) {
	for fixture, code := range map[string]string{"oracle_unreachable.json": oracle.CodeConnection, "oracle_bad_password.json": oracle.CodeAuthFailed} {
		c, _ := newCollector(t, fixture, nil)
		items := c.CollectFast(context.Background())
		if len(items) != 1 || find(t, items, "oracle.instance", "db_up", nil) != 0 {
			t.Errorf("%s: %+v", fixture, items)
		}
		if st := statuses(c)["oracle.instance"]; st.ErrorCode != code {
			t.Errorf("%s: %+v", fixture, st)
		}
	}
}

func TestTasksEnqueue(t *testing.T) {
	c, _ := newCollector(t, "oracle26ai_cdb_ok.json", nil)
	tasks := c.Tasks(nil, "0.1.0", time.Minute, nil)
	if len(tasks) != 2 || tasks[1].Interval != oracle.MinSlowInterval {
		t.Errorf("tarefas: %+v", tasks)
	}
}
