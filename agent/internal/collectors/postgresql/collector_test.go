package postgresql_test

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"math"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/postgresql/postgresqltest"
	"advisor/agent/internal/payload"
)

const ref = "0193f6c2-7a1b-7c3d-8e4f-00000000000a"

var t0 = time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC)

func newCollector(t *testing.T, fixture string, logs *bytes.Buffer) (*postgresql.Collector, *postgresqltest.Replay) {
	t.Helper()
	r, err := postgresqltest.Load("testdata/" + fixture)
	if err != nil {
		t.Fatal(err)
	}
	if logs == nil {
		logs = &bytes.Buffer{}
	}
	log := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	c, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: r, Log: log, Now: func() time.Time { return t0 }})
	if err != nil {
		t.Fatal(err)
	}
	return c, r
}

func db(name string) map[string]string { return map[string]string{"database": name} }

func find(t *testing.T, items []payload.TelemetryItem, collector, name string, labels map[string]string) float64 {
	t.Helper()
	for _, it := range items {
		if it.Collector != collector {
			continue
		}
		for _, m := range it.Metrics {
			if m.Name == name && sameLabels(m.Labels, labels) {
				return m.Value
			}
		}
	}
	t.Fatalf("amostra %s %v não encontrada em %s", name, labels, collector)
	return 0
}

func has(items []payload.TelemetryItem, collector, name string, labels map[string]string) bool {
	for _, it := range items {
		if it.Collector != collector {
			continue
		}
		for _, m := range it.Metrics {
			if m.Name == name && (labels == nil || sameLabels(m.Labels, labels)) {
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

// assertCatalog falha se alguma amostra não passaria na ingestão (catálogo E10-01) ou se o item
// não atende ao contrato (ao menos uma métrica, coletor postgresql.*).
func assertCatalog(t *testing.T, items []payload.TelemetryItem) {
	t.Helper()
	for _, it := range items {
		if len(it.Metrics) == 0 {
			t.Errorf("%s: item sem métricas", it.Collector)
		}
		if !strings.HasPrefix(it.Collector, "postgresql.") || it.InstanceRef != ref || it.CollectedAt.IsZero() {
			t.Errorf("item com cabeçalho errado: %s %s %s", it.Collector, it.InstanceRef, it.CollectedAt)
		}
		for _, m := range it.Metrics {
			for _, p := range postgresql.ValidateSample(m) {
				t.Errorf("%s: %s", it.Collector, p)
			}
		}
	}
}

func TestCollectFastPostgreSQL17(t *testing.T) {
	c, _ := newCollector(t, "postgresql17_ok.json", nil)
	ctx := context.Background()
	first := c.CollectFast(ctx)
	assertCatalog(t, first)
	if len(first) != 5 {
		t.Fatalf("itens: %d, esperados 5 (instance, sessions, locks, stat_database, waits)", len(first))
	}
	checks := []struct {
		collector, metric string
		labels            map[string]string
		want              float64
	}{
		{"postgresql.instance", "db_up", nil, 1},
		{"postgresql.instance", "db_collector_up", nil, 1},
		{"postgresql.sessions", "db_active_sessions", db("advisor_dev"), 3},
		{"postgresql.sessions", "db_active_sessions", db("vendas"), 1},
		{"postgresql.sessions", "db_connections_total", nil, 12},
		{"postgresql.sessions", "db_connections_max", nil, 100},
		{"postgresql.sessions", "db_connections_usable_max", nil, 97},
		{"postgresql.locks", "db_blocked_sessions", db("advisor_dev"), 2},
		{"postgresql.stat_database", "db_transactions_total", db("advisor_dev"), 1000},
		{"postgresql.stat_database", "db_io_read_bytes_total", db("advisor_dev"), 819200},
		{"postgresql.stat_database", "db_deadlocks_total", nil, 2},
		{"postgresql.stat_database", "db_collector_up", nil, 1},
	}
	for _, ck := range checks {
		if got := find(t, first, ck.collector, ck.metric, ck.labels); got != ck.want {
			t.Errorf("%s %s %v = %v, esperado %v", ck.collector, ck.metric, ck.labels, got, ck.want)
		}
	}
	if has(first, "postgresql.stat_database", "db_cache_hit_ratio", nil) {
		t.Error("sem coleta anterior não há cache hit ratio")
	}
	second := c.CollectFast(ctx)
	assertCatalog(t, second)
	if got := find(t, second, "postgresql.stat_database", "db_cache_hit_ratio", nil); math.Abs(got-0.9) > 1e-9 {
		t.Errorf("cache hit ratio do intervalo = %v, esperado 0.9", got)
	}
	caps := c.Capabilities()
	if caps == nil || caps.Version.Major != 17 || caps.PgssSchema != "public" || len(caps.MissingPermissions()) != 0 {
		t.Fatalf("capacidades: %+v", caps)
	}
	for _, s := range c.Statuses() {
		want := postgresql.StateOK
		if slices.Contains(postgresql.SlowCollectors, s.Collector) {
			want = postgresql.StateStarting
		}
		if s.State != want {
			t.Errorf("%s: estado %s, esperado %s", s.Collector, s.State, want)
		}
	}
}

func TestCollectSlowStatementsDelta(t *testing.T) {
	c, r := newCollector(t, "postgresql17_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	first := c.CollectSlow(ctx)
	assertCatalog(t, first)
	if got := find(t, first, "postgresql.database_size", "db_database_size_bytes", db("advisor_dev")); got != 52428800 {
		t.Errorf("tamanho: %v", got)
	}
	if has(first, "postgresql.database_size", "db_database_size_bytes", db("vendas")) {
		t.Error("banco sem acesso (tamanho nulo) não deveria gerar amostra")
	}
	if has(first, "postgresql.statements", "db_query_duration_ms", nil) {
		t.Error("sem leitura anterior não há média")
	}
	second := c.CollectSlow(ctx)
	assertCatalog(t, second)
	if got := find(t, second, "postgresql.statements", "db_query_duration_ms", db("advisor_dev")); got != 20 {
		t.Errorf("média do intervalo = %v ms, esperado 20 ((1300-500)/(140-100))", got)
	}
	if has(second, "postgresql.statements", "db_query_duration_ms", db("postgres")) {
		t.Error("banco sem chamadas no intervalo não deveria gerar média")
	}
	var pgss []string
	for _, q := range r.Queries() {
		if strings.Contains(q, "pg_stat_statements(") && strings.Contains(q, "coletor: postgresql.statements") {
			pgss = append(pgss, q)
		}
	}
	if len(pgss) != 2 || !strings.Contains(pgss[0], `"public".pg_stat_statements(false)`) {
		t.Errorf("consulta do pg_stat_statements sem o schema entre aspas: %q", pgss)
	}
}

func TestMissingPgMonitorShowsGrant(t *testing.T) {
	var logs bytes.Buffer
	c, _ := newCollector(t, "postgresql15_missing_pg_monitor.json", &logs)
	items := c.CollectFast(context.Background())
	assertCatalog(t, items)
	caps := c.Capabilities()
	got := postgresql.GrantStatements(caps.Login, caps.MissingPermissions())
	if len(got) != 1 || got[0] != `GRANT pg_monitor TO "monitor""teste";` {
		t.Errorf("GRANT: %q", got)
	}
	if !strings.Contains(logs.String(), "permissões faltando") {
		t.Error("deveria avisar no log das permissões que faltam")
	}
	slow := c.CollectSlow(context.Background())
	if has(slow, "postgresql.statements", "db_collector_up", nil) {
		t.Error("sem pg_stat_statements o coletor fica desligado, sem item")
	}
	// O motivo precisa chegar ao heartbeat: sem código, ToHeartbeat não monta o lastError.
	reasons := map[string]string{}
	for _, s := range c.HeartbeatStatuses() {
		if s.State == postgresql.StateDisabled && s.LastError != nil {
			reasons[s.ID] = s.LastError.Code
		}
	}
	for _, id := range []string{"postgresql.statements", "postgresql.query_stats"} {
		if reasons[id] != postgresql.CodeExtensionMissing {
			t.Errorf("%s: motivo %q no heartbeat, esperado %s", id, reasons[id], postgresql.CodeExtensionMissing)
		}
	}
}

func TestPgssNotLoadedDisables(t *testing.T) {
	var logs bytes.Buffer
	c, r := newCollector(t, "postgresql17_pgss_not_loaded.json", &logs)
	caps, err := postgresql.Detect(context.Background(), r, mustScripts(t))
	if err != nil {
		t.Fatal(err)
	}
	if w := strings.Join(caps.Warnings(), "|"); !strings.Contains(w, "réplica") {
		t.Errorf("aviso de réplica: %q", w)
	}
	items := c.CollectSlow(context.Background())
	if has(items, "postgresql.statements", "db_collector_up", nil) {
		t.Error("extensão não carregada: coletor desligado, sem item")
	}
	for _, s := range c.Statuses() {
		if s.Collector == "postgresql.statements" && (s.State != postgresql.StateDisabled || s.ErrorCode != postgresql.CodeUnsupported) {
			t.Errorf("statements: %+v", s)
		}
	}
	found := false
	for _, q := range r.Queries() {
		found = found || strings.Contains(q, `"monitoramento".pg_stat_statements(false)`)
	}
	if !found {
		t.Error("deveria usar o schema da extensão")
	}
}

func mustScripts(t *testing.T) map[string]postgresql.Script {
	t.Helper()
	s, err := postgresql.LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestUnsupportedVersionDisablesCollection(t *testing.T) {
	c, _ := newCollector(t, "postgresql14_unsupported.json", nil)
	items := c.CollectFast(context.Background())
	if len(items) != 1 || items[0].Collector != postgresql.CollectorInstance {
		t.Fatalf("só o item da instância era esperado: %+v", items)
	}
	if find(t, items, postgresql.CollectorInstance, "db_up", nil) != 1 || find(t, items, postgresql.CollectorInstance, "db_collector_up", nil) != 0 {
		t.Error("versão antiga: db_up = 1 e db_collector_up = 0")
	}
	if len(c.CollectSlow(context.Background())) != 0 {
		t.Error("coleta lenta deveria ficar desligada")
	}
	for _, s := range c.Statuses() {
		if s.Collector == postgresql.CollectorInstance {
			if s.ErrorCode != "UNSUPPORTED_VERSION" {
				t.Errorf("instância: %+v", s)
			}
		} else if s.State != postgresql.StateDisabled {
			t.Errorf("%s deveria estar desligado: %+v", s.Collector, s)
		}
	}
}

func TestUnreachableInstance(t *testing.T) {
	c, _ := newCollector(t, "postgresql_unreachable.json", nil)
	items := c.CollectFast(context.Background())
	if len(items) != 1 || find(t, items, postgresql.CollectorInstance, "db_up", nil) != 0 {
		t.Fatalf("instância fora: só db_up = 0; veio %+v", items)
	}
	if len(c.CollectSlow(context.Background())) != 0 {
		t.Error("coleta lenta com a instância fora")
	}
	hb := c.HeartbeatStatuses()
	for _, h := range hb {
		if h.InstanceRef == nil || *h.InstanceRef != ref {
			t.Errorf("%s: instanceRef %v", h.ID, h.InstanceRef)
		}
		if h.ID == postgresql.CollectorInstance && (h.LastError == nil || h.LastError.Code != postgresql.CodeConnection) {
			t.Errorf("instância: %+v", h)
		}
	}
}

func TestLoginFailedIsAuth(t *testing.T) {
	c, _ := newCollector(t, "postgresql_login_failed.json", nil)
	c.CollectFast(context.Background())
	for _, s := range c.Statuses() {
		if s.Collector == postgresql.CollectorInstance && s.ErrorCode != postgresql.CodeAuthFailed {
			t.Errorf("login recusado: %+v", s)
		}
	}
}

type sink struct{ items []buffer.Item }

func (s *sink) Enqueue(_ context.Context, it buffer.Item) (int, error) {
	s.items = append(s.items, it)
	return 0, nil
}

func TestTasksEnqueueTelemetryBatches(t *testing.T) {
	c, _ := newCollector(t, "postgresql17_ok.json", nil)
	var s sink
	tasks := c.Tasks(&s, "1.0.0", 15*time.Second, nil)
	if len(tasks) != 2 || tasks[0].Interval != 15*time.Second || tasks[1].Interval != postgresql.MinSlowInterval {
		t.Fatalf("tarefas: %+v", tasks)
	}
	if tasks[0].Name != "postgresql.fast/"+ref || tasks[1].Name != "postgresql.slow/"+ref {
		t.Errorf("nomes: %s %s", tasks[0].Name, tasks[1].Name)
	}
	for _, tk := range tasks {
		if err := tk.Run(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.items) != 2 {
		t.Fatalf("lotes no buffer: %d", len(s.items))
	}
}

// Esperas: sessões × tempo entre amostras, por classe; ociosas fora; buraco grande não multiplica.
func TestWaitsAccumulate(t *testing.T) {
	r, err := postgresqltest.Load("testdata/postgresql17_ok.json")
	if err != nil {
		t.Fatal(err)
	}
	now := t0
	log := slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))
	c, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: r, Log: log, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	first := c.CollectFast(ctx)
	assertCatalog(t, first)
	for _, class := range postgresql.WaitClasses {
		if got := find(t, first, "postgresql.waits", "db_wait_duration_ms", map[string]string{"wait_class": class}); got != 0 {
			t.Errorf("primeira amostra %s = %v, esperado 0", class, got)
		}
	}
	now = t0.Add(time.Minute) // 2ª amostra: Lock 3, LWLock 1, IPC 1
	second := c.CollectFast(ctx)
	want := map[string]float64{"lock": 3 * 60000, "latch": 60000, "other": 60000, "buffer_io": 0, "buffer_latch": 0, "network_io": 0}
	for class, w := range want {
		if got := find(t, second, "postgresql.waits", "db_wait_duration_ms", map[string]string{"wait_class": class}); got != w {
			t.Errorf("%s = %v, esperado %v", class, got, w)
		}
	}
	now = now.Add(time.Hour) // buraco: a amostra não é multiplicada por 1 h
	third := c.CollectFast(ctx)
	if got := find(t, third, "postgresql.waits", "db_wait_duration_ms", map[string]string{"wait_class": "lock"}); got != 3*60000 {
		t.Errorf("depois do buraco lock = %v, esperado %v", got, 3*60000)
	}
}

// DB-009: top N tabelas do banco da conexão; sem idade quando nunca analisada.
func TestTableStats(t *testing.T) {
	c, _ := newCollector(t, "postgresql17_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	items := c.CollectSlow(ctx)
	assertCatalog(t, items)
	tbl := func(name string) map[string]string { return map[string]string{"database": "postgres", "table": name} }
	if got := find(t, items, "postgresql.table_stats", "db_table_stats_modified_rows", tbl("public.pedidos")); got != 120000 {
		t.Errorf("modificadas: %v", got)
	}
	if got := find(t, items, "postgresql.table_stats", "db_table_live_rows", tbl("public.pedidos")); got != 400000 {
		t.Errorf("vivas: %v", got)
	}
	if got := find(t, items, "postgresql.table_stats", "db_table_stats_age_ms", tbl("public.pedidos")); got != 259200000 {
		t.Errorf("idade: %v", got)
	}
	if has(items, "postgresql.table_stats", "db_table_stats_age_ms", tbl("app.nunca_analisada")) {
		t.Error("tabela nunca analisada não tem idade")
	}
	for _, it := range items {
		if p := postgresql.ValidateCardinality(it.Metrics); len(p) > 0 {
			t.Errorf("%s: %v", it.Collector, p)
		}
	}
}

// O LIMIT dos scripts por objeto é o teto do catálogo.
func TestObjectScriptsLimit(t *testing.T) {
	for _, name := range []string{"table_stats.sql", "table_scans.sql"} {
		b, err := os.ReadFile("../../../scripts/postgresql/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), fmt.Sprintf("LIMIT %d;", collect.ObjectSeriesPerDatabase)) {
			t.Errorf("%s: LIMIT diferente de ObjectSeriesPerDatabase (%d)", name, collect.ObjectSeriesPerDatabase)
		}
	}
}

// DB-008: varreduras e índices sem uso por tabela.
func TestTableScans(t *testing.T) {
	c, _ := newCollector(t, "postgresql17_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	items := c.CollectSlow(ctx)
	assertCatalog(t, items)
	tbl := map[string]string{"database": "postgres", "table": "public.pedidos"}
	for metric, want := range map[string]float64{"db_table_seq_scans_total": 900, "db_table_seq_rows_read_total": 360000000,
		"db_table_index_scans_total": 12, "db_table_unused_indexes": 2} {
		if got := find(t, items, "postgresql.table_scans", metric, tbl); got != want {
			t.Errorf("%s = %v, esperado %v", metric, got, want)
		}
	}
}

// DB-007: deltas por queryid; consulta nova ou com acumulado menor fica de fora; nunca o texto.
func TestQueryStatsDeltas(t *testing.T) {
	c, _ := newCollector(t, "postgresql17_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	if first := c.CollectSlow(ctx); has(first, "postgresql.query_stats", "db_statement_executions", map[string]string{"database": "app", "query_id": "42"}) {
		t.Fatal("primeira leitura não tem delta")
	}
	items := c.CollectSlow(ctx)
	assertCatalog(t, items)
	q := func(id string) map[string]string { return map[string]string{"database": "app", "query_id": id} }
	for metric, want := range map[string]float64{"db_statement_executions": 50, "db_statement_duration_ms": 60, "db_statement_logical_reads": 100} {
		if got := find(t, items, "postgresql.query_stats", metric, q("-123456789")); got != want {
			t.Errorf("%s = %v, esperado %v", metric, got, want)
		}
	}
	if has(items, "postgresql.query_stats", "db_statement_cpu_ms", q("-123456789")) {
		t.Error("PostgreSQL não mede CPU por consulta")
	}
	for _, id := range []string{"42", "99", "7"} { // acumulado menor, nova, sem execuções
		if has(items, "postgresql.query_stats", "db_statement_executions", q(id)) {
			t.Errorf("consulta %s não deveria ter delta", id)
		}
	}
	b, _ := os.ReadFile("../../../scripts/postgresql/query_stats.sql")
	if !strings.Contains(string(b), "pg_stat_statements(false)") || regexp.MustCompile(`\bs\.query\b`).Match(b) {
		t.Error("query_stats.sql não pode ler o texto da consulta")
	}
	if !strings.Contains(string(b), fmt.Sprintf("rn <= %d", collect.QueryCandidatesPerDatabase)) {
		t.Error("query_stats.sql: candidatos diferentes de QueryCandidatesPerDatabase")
	}
}
