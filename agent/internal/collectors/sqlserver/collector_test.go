package sqlserver_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/collectors/sqlserver/sqlservertest"
	"advisor/agent/internal/payload"
)

const ref = "0b6f2c1e-6f7a-4c8e-9a51-3d2f4b5c6d7e"

var t0 = time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)

func newCollector(t *testing.T, fixture string, logs *bytes.Buffer) (*sqlserver.Collector, *sqlservertest.Replay) {
	t.Helper()
	r, err := sqlservertest.Load("testdata/" + fixture)
	if err != nil {
		t.Fatal(err)
	}
	if logs == nil {
		logs = &bytes.Buffer{}
	}
	log := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	c, err := sqlserver.New(sqlserver.Options{InstanceRef: ref, Querier: r, Log: log, Now: func() time.Time { return t0 }})
	if err != nil {
		t.Fatal(err)
	}
	return c, r
}

// find devolve o valor da amostra (nome + rótulos) num conjunto de itens.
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

func has(items []payload.TelemetryItem, collector, name string) bool {
	for _, it := range items {
		if it.Collector == collector {
			for _, m := range it.Metrics {
				if m.Name == name {
					return true
				}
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

func db(name string) map[string]string { return map[string]string{"database": name} }

func TestCollectFastSQLServer2019(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	items := c.CollectFast(context.Background())
	assertCatalog(t, items)

	want := map[string]bool{"sqlserver.instance": true, "sqlserver.sessions": true, "sqlserver.waits": true, "sqlserver.locks": true, "sqlserver.deadlocks": true,
		"sqlserver.performance": true, "sqlserver.system": true, "sqlserver.transaction_log": true}
	if len(items) != len(want) {
		t.Fatalf("itens: %d, esperados %d", len(items), len(want))
	}
	for _, it := range items {
		if !want[it.Collector] {
			t.Errorf("coletor inesperado %s", it.Collector)
		}
		if it.InstanceRef != ref || !it.CollectedAt.Equal(t0) {
			t.Errorf("%s: instanceRef/collectedAt errados: %s %s", it.Collector, it.InstanceRef, it.CollectedAt)
		}
		if find(t, items, it.Collector, "db_collector_up", nil) != 1 {
			t.Errorf("%s: db_collector_up deveria ser 1", it.Collector)
		}
	}
	checks := []struct {
		collector, metric string
		labels            map[string]string
		want              float64
	}{
		{"sqlserver.instance", "db_up", nil, 1},
		{"sqlserver.instance", "db_database_state", db("app"), 0},
		{"sqlserver.instance", "db_database_state", db("quebrado"), 4},
		{"sqlserver.instance", "db_database_state", db("espelho"), 1},
		{"sqlserver.sessions", "db_connections_total", nil, 23},
		{"sqlserver.sessions", "db_connections_max", nil, 32767},
		{"sqlserver.sessions", "db_connections_usable_max", nil, 0},
		{"sqlserver.sessions", "db_active_sessions", db("app"), 4},
		{"sqlserver.sessions", "db_active_sessions", db("tempdb"), 0},
		{"sqlserver.locks", "db_blocked_sessions", db("app"), 2},
		{"sqlserver.locks", "db_blocked_sessions", db("master"), 0},
		{"sqlserver.deadlocks", "db_deadlocks_total", nil, 7},
		{"sqlserver.performance", "db_transactions_total", db("app"), 5000},
		{"sqlserver.performance", "db_batch_requests_total", nil, 123456},
		{"sqlserver.performance", "db_cache_hit_ratio", nil, 0.995},
		{"sqlserver.performance", "db_page_life_expectancy_ms", nil, 4200000},
		{"sqlserver.system", "db_server_memory_total_bytes", nil, 17179869184},
		{"sqlserver.system", "db_server_memory_available_bytes", nil, 4294967296},
		{"sqlserver.transaction_log", "db_log_used_ratio", db("app"), 0.75},
		{"sqlserver.transaction_log", "db_log_reuse_wait", db("app"), 2},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "lock"}, 6000},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "buffer_io"}, 12000},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "tran_log_io"}, 8000},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "cpu"}, 3000},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "parallelism"}, 8000},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "network_io"}, 900},
		{"sqlserver.waits", "db_wait_duration_ms", map[string]string{"wait_class": "other"}, 7},
	}
	for _, k := range checks {
		if got := find(t, items, k.collector, k.metric, k.labels); got != k.want {
			t.Errorf("%s %v = %v, esperado %v", k.metric, k.labels, got, k.want)
		}
	}
	// As esperas ociosas (LAZYWRITER_SLEEP, SLEEP_TASK, XE_TIMER_EVENT) não viram métrica.
	for _, it := range items {
		if it.Collector != "sqlserver.waits" {
			continue
		}
		if n := len(it.Metrics); n != 8 { // 7 classes + db_collector_up
			t.Errorf("waits: %d amostras, esperadas 8", n)
		}
	}
	if has(items, "sqlserver.system", "db_cpu_usage_ratio") {
		t.Error("a primeira coleta não tem base para o uso de CPU")
	}
	caps := c.Capabilities()
	// Banco fora do ar com Query Store ligado (quebrado) não é consultado nem conta como online.
	if caps != nil && (len(caps.OnlineDatabases()) != 6 || !strings.Contains(strings.Join(caps.Warnings(), "\n"), "quebrado (SUSPECT), espelho (RESTORING)")) {
		t.Errorf("bancos: %d online; avisos %v", len(caps.OnlineDatabases()), caps.Warnings())
	}
	if caps == nil || caps.Version.Major != 15 || len(caps.QueryStoreDatabases()) != 1 || len(caps.MissingPermissions()) != 0 {
		t.Fatalf("capacidades: %+v", caps)
	}
}

func TestCollectSlowQueryStoreDelta(t *testing.T) {
	var logs bytes.Buffer
	c, r := newCollector(t, "sqlserver2019_ok.json", &logs)
	ctx := context.Background()
	c.CollectFast(ctx)

	first := c.CollectSlow(ctx)
	assertCatalog(t, first)
	if find(t, first, "sqlserver.database_size", "db_database_size_bytes", db("app")) != 5368709120 {
		t.Error("tamanho do banco app")
	}
	if find(t, first, "sqlserver.database_size", "db_io_read_bytes_total", db("app")) != 987654321 {
		t.Error("bytes lidos do banco app")
	}
	if find(t, first, "sqlserver.database_size", "db_io_reads_total", db("app")) != 1000 ||
		find(t, first, "sqlserver.database_size", "db_io_read_stall_ms_total", db("app")) != 8000 ||
		find(t, first, "sqlserver.database_size", "db_io_writes_total", db("app")) != 500 ||
		find(t, first, "sqlserver.database_size", "db_io_write_stall_ms_total", db("app")) != 1000 {
		t.Error("operações e espera de disco do banco app")
	}
	if find(t, first, "sqlserver.database_size", "db_io_write_bytes_total", db("legado")) != 0 {
		t.Error("bytes escritos do banco legado")
	}
	if find(t, first, "sqlserver.volumes", "db_volume_available_bytes", map[string]string{"mount": `D:\`}) != 10737418240 {
		t.Error("espaço livre do volume D")
	}
	// Compartilhamento de rede: o nome da outra máquina não sai.
	if find(t, first, "sqlserver.volumes", "db_volume_size_bytes", map[string]string{"mount": "rede de 200 GiB"}) != 214748364800 {
		t.Error("volume de rede")
	}
	// Primeira leitura do Query Store: sem base de comparação, nenhuma média (nada inventado).
	if has(first, "sqlserver.query_store", "db_query_duration_ms") {
		t.Error("a primeira coleta do Query Store não deveria ter média")
	}
	if find(t, first, "sqlserver.query_store", "db_collector_up", nil) != 1 {
		t.Error("query_store deveria estar ok")
	}

	second := c.CollectSlow(ctx)
	// Execuções novas: intervalo 42 (+300 exec, +6 s) e 43 (+100 exec, +5 s) → 11 s / 400 = 27,5 ms.
	if got := find(t, second, "sqlserver.query_store", "db_query_duration_ms", db("app")); math.Abs(got-27.5) > 1e-9 {
		t.Errorf("db_query_duration_ms = %v, esperado 27.5", got)
	}
	// Banco legado tem Query Store ligado, mas o login não tem acesso: nunca é consultado.
	if n := r.Calls("sqlserver.query_store@legado"); n != 0 {
		t.Errorf("banco sem acesso consultado %d vez(es)", n)
	}
	if n := r.Calls("sqlserver.query_store@app"); n != 2 {
		t.Errorf("Query Store do app consultado %d vez(es), esperado 2", n)
	}

	// Deadlock novo no system_health entre duas coletas: aviso no log, sem texto de SQL.
	fast := c.CollectFast(ctx)
	// CPU: 60 s de processador em 60 s de relógio, com 4 processadores.
	if got := find(t, fast, "sqlserver.system", "db_cpu_usage_ratio", nil); got != 0.25 {
		t.Errorf("CPU: %v, esperado 0.25", got)
	}
	if !strings.Contains(logs.String(), "deadlock registrado pela sessão system_health") {
		t.Errorf("deveria registrar o deadlock novo no log: %s", logs.String())
	}
}

func TestMissingPermissionsSQLServer2025(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2025_missing_permissions.json", nil)
	items := c.CollectFast(context.Background())
	assertCatalog(t, items)
	caps := c.Capabilities()
	if caps == nil {
		t.Fatal("sem capacidades")
	}
	got := sqlserver.GrantStatements(caps.Login, caps.MissingPermissions())
	want := []string{
		"GRANT VIEW SERVER PERFORMANCE STATE TO [monitor]]teste];",
		"GRANT CONNECT ANY DATABASE TO [monitor]]teste];",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("GRANTs:\n%s\nesperado:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if find(t, items, "sqlserver.instance", "db_up", nil) != 1 {
		t.Error("a instância respondeu: db_up = 1")
	}
	for _, id := range sqlserver.FastCollectors {
		if find(t, items, id, "db_collector_up", nil) != 0 {
			t.Errorf("%s deveria falhar", id)
		}
	}
	for _, s := range c.Statuses() {
		if s.Collector == "sqlserver.sessions" && (s.State != sqlserver.StateError || s.ErrorCode != sqlserver.CodePermissionDenied) {
			t.Errorf("status de sessions: %+v", s)
		}
	}
	// Sem acesso a nenhum banco com Query Store: coletor desligado, sem item.
	slow := c.CollectSlow(context.Background())
	if has(slow, "sqlserver.query_store", "db_collector_up") {
		t.Error("query_store sem banco acessível não deveria gerar item")
	}
	reason := ""
	for _, s := range c.HeartbeatStatuses() {
		if s.ID == "sqlserver.query_store" && s.State == sqlserver.StateDisabled && s.LastError != nil {
			reason = s.LastError.Code
		}
	}
	if reason != sqlserver.CodeQueryStoreOff {
		t.Errorf("query_store: motivo %q no heartbeat, esperado %s", reason, sqlserver.CodeQueryStoreOff)
	}
}

func TestUnsupportedVersionDisablesCollection(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2016_unsupported.json", nil)
	items := c.CollectFast(context.Background())
	if len(items) != 1 || items[0].Collector != "sqlserver.instance" {
		t.Fatalf("só o item da instância era esperado: %+v", items)
	}
	if find(t, items, "sqlserver.instance", "db_up", nil) != 1 || find(t, items, "sqlserver.instance", "db_collector_up", nil) != 0 {
		t.Error("versão antiga: db_up = 1 e db_collector_up = 0")
	}
	if len(c.CollectSlow(context.Background())) != 0 {
		t.Error("coleta lenta deveria ficar desligada")
	}
	for _, s := range c.Statuses() {
		if s.Collector != sqlserver.CollectorInstance && s.State != sqlserver.StateDisabled {
			t.Errorf("%s deveria estar desligado: %+v", s.Collector, s)
		}
	}
}

func TestUnreachableInstance(t *testing.T) {
	c, _ := newCollector(t, "sqlserver_unreachable.json", nil)
	items := c.CollectFast(context.Background())
	if len(items) != 1 {
		t.Fatalf("instância fora: só o item da instância, veio %d", len(items))
	}
	if find(t, items, "sqlserver.instance", "db_up", nil) != 0 {
		t.Error("db_up deveria ser 0")
	}
	if got := c.CollectSlow(context.Background()); len(got) != 0 {
		t.Errorf("coleta lenta com a instância fora: %d itens", len(got))
	}
	st := c.Statuses()
	for _, s := range st {
		if s.Collector == sqlserver.CollectorInstance && s.ErrorCode != sqlserver.CodeConnection {
			t.Errorf("código: %+v", s)
		}
	}
	hb := c.HeartbeatStatuses()
	if len(hb) != len(st) {
		t.Fatalf("heartbeat: %d estados, esperados %d", len(hb), len(st))
	}
	for _, h := range hb {
		if h.InstanceRef == nil || *h.InstanceRef != ref {
			t.Errorf("%s: instanceRef %v", h.ID, h.InstanceRef)
		}
		if h.ID == sqlserver.CollectorInstance {
			if h.State != sqlserver.StateError || h.LastError == nil || h.LastError.Code != sqlserver.CodeConnection || h.LastSuccessAt != nil {
				t.Errorf("instância no heartbeat: %+v", h)
			}
		}
	}
}

type sink struct{ items []buffer.Item }

func (s *sink) Enqueue(_ context.Context, it buffer.Item) (int, error) {
	s.items = append(s.items, it)
	return 0, nil
}

func TestTasksEnqueueTelemetryBatches(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	var s sink
	tasks := c.Tasks(&s, "1.2.3", 30*time.Second, nil)
	if len(tasks) != 2 || tasks[0].Interval != 30*time.Second || tasks[1].Interval != sqlserver.MinSlowInterval {
		t.Fatalf("tarefas: %+v", tasks)
	}
	if tasks[0].Name == tasks[1].Name || !strings.Contains(tasks[0].Name, ref) {
		t.Fatalf("nomes: %s %s", tasks[0].Name, tasks[1].Name)
	}
	for _, task := range tasks {
		if err := task.Run(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.items) != 2 {
		t.Fatalf("lotes: %d", len(s.items))
	}
	for _, it := range s.items {
		if it.Kind != "telemetry" || it.ContentEncoding != "gzip" {
			t.Fatalf("item: %+v", it)
		}
		zr, err := gzip.NewReader(bytes.NewReader(it.Body))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(zr)
		var b payload.TelemetryBatch
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&b); err != nil {
			t.Fatal(err)
		}
		if b.SchemaVersion != 1 || b.AgentVersion != "1.2.3" || b.ID != it.ID || len(b.Items) == 0 {
			t.Fatalf("lote: %+v", b)
		}
		assertCatalog(t, b.Items)
	}
}

// O intervalo vigente (config remota) substitui o do cadastro a cada agendamento; o lento segue
// com o piso de 5 min.
func TestTasksFollowCurrentInterval(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	var s sink
	cur := 30 * time.Second
	tasks := c.Tasks(&s, "1.2.3", 60*time.Second, func() time.Duration { return cur })
	if tasks[0].IntervalFn == nil || tasks[0].IntervalFn() != 30*time.Second {
		t.Fatalf("rápido: %+v", tasks[0])
	}
	if tasks[1].IntervalFn() != sqlserver.MinSlowInterval {
		t.Fatalf("lento com intervalo curto: %v", tasks[1].IntervalFn())
	}
	cur = 10 * time.Minute
	if tasks[0].IntervalFn() != 10*time.Minute || tasks[1].IntervalFn() != 10*time.Minute {
		t.Fatalf("depois da mudança: %v %v", tasks[0].IntervalFn(), tasks[1].IntervalFn())
	}
	if nilTasks := c.Tasks(&s, "1.2.3", 60*time.Second, nil); nilTasks[0].IntervalFn != nil || nilTasks[1].IntervalFn != nil {
		t.Fatal("sem função, o intervalo é o fixo")
	}
}

func TestTableFromStatement(t *testing.T) {
	cases := map[string]string{
		"[app].[dbo].[Pedidos]":     "dbo.Pedidos",
		"[app].[vendas].[Itens]]X]": "vendas.Itens]X",
		"[a.b].[s].[t.c]":           "s.t.c",
		"app.dbo.Pedidos":           "dbo.Pedidos",
	}
	for in, want := range cases {
		if got := sqlserver.TableFromStatement(in); got != want {
			t.Errorf("%s = %q, esperado %q", in, got, want)
		}
	}
}

// DB-008: índices ausentes por tabela, sem as colunas sugeridas.
func TestMissingIndexes(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	items := c.CollectSlow(ctx)
	assertCatalog(t, items)
	tbl := func(name string) map[string]string { return map[string]string{"database": "app", "table": name} }
	if got := find(t, items, "sqlserver.missing_indexes", "db_table_missing_index_uses_total", tbl("dbo.Pedidos")); got != 1500 {
		t.Errorf("usos: %v", got)
	}
	if got := find(t, items, "sqlserver.missing_indexes", "db_table_missing_index_impact_ratio", tbl("dbo.Pedidos")); got != 0.875 {
		t.Errorf("ganho: %v", got)
	}
	for _, it := range items {
		if p := collect.ValidateCardinality(it.Metrics); len(p) > 0 {
			t.Errorf("%s: %v", it.Collector, p)
		}
	}
	b, _ := os.ReadFile("../../../scripts/sqlserver/missing_indexes.sql")
	if !strings.Contains(string(b), fmt.Sprintf("r.rn <= %d", collect.ObjectSeriesPerDatabase)) {
		t.Errorf("missing_indexes.sql: top N diferente de ObjectSeriesPerDatabase")
	}
	for _, col := range []string{"equality_columns", "inequality_columns", "included_columns"} {
		if strings.Contains(string(b), col) {
			t.Errorf("missing_indexes.sql não deve ler %s", col)
		}
	}
}

// DB-007: deltas por query_hash, com CPU; texto e plano nunca são lidos.
func TestQueryStatsDeltas(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	c.CollectSlow(ctx)
	items := c.CollectSlow(ctx)
	assertCatalog(t, items)
	q := map[string]string{"database": "app", "query_id": "0x1A2B3C4D5E6F7081"}
	for metric, want := range map[string]float64{"db_statement_executions": 10, "db_statement_duration_ms": 50,
		"db_statement_cpu_ms": 30, "db_statement_logical_reads": 200} {
		if got := find(t, items, "sqlserver.query_stats", metric, q); got != want {
			t.Errorf("%s = %v, esperado %v", metric, got, want)
		}
	}
	b, _ := os.ReadFile("../../../scripts/sqlserver/query_stats.sql")
	for _, forbidden := range []string{"dm_exec_sql_text", "dm_exec_query_plan", "statement_start_offset"} {
		if strings.Contains(string(b), forbidden) {
			t.Errorf("query_stats.sql não deve usar %s", forbidden)
		}
	}
	if !strings.Contains(string(b), fmt.Sprintf("r.rn <= %d", collect.QueryCandidatesPerDatabase)) {
		t.Error("query_stats.sql: candidatos diferentes de QueryCandidatesPerDatabase")
	}
}

// T-102: DB-009 e uso de índices no SQL Server aparecem como cobertura parcial, nunca "ok".
func TestPermissionGapsNeverOK(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	ctx := context.Background()
	c.CollectFast(ctx)
	c.CollectSlow(ctx)
	got := map[string]sqlserver.Status{}
	for _, s := range c.Statuses() {
		got[s.Collector] = s
	}
	for _, g := range sqlserver.PermissionGaps {
		s, ok := got[g.Collector]
		if !ok || s.State != sqlserver.StateDisabled || s.ErrorCode != sqlserver.CodePermissionNotGranted || !strings.Contains(s.ErrorMessage, "cobertura parcial") {
			t.Errorf("%s: %+v", g.Collector, s)
		}
	}
	var hb []string
	for _, s := range c.HeartbeatStatuses() {
		if s.LastError != nil && s.LastError.Code == sqlserver.CodePermissionNotGranted {
			hb = append(hb, s.ID)
		}
	}
	if len(hb) != len(sqlserver.PermissionGaps) {
		t.Errorf("heartbeat sem as lacunas de permissão: %v", hb)
	}
}
