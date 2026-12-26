package sqlserver

import (
	"fmt"
	"sort"
	"time"

	"advisor/agent/internal/payload"
)

// Os normalizadores são funções puras: linhas do script → amostras do catálogo. Testados com
// resultados gravados (testdata/*.json).

// normSessions: sessions.sql → db_connections_total, db_connections_max, db_connections_usable_max
// e db_active_sessions. usable_max = "user connections"; 0 (sem limite configurado) vai explícito,
// para a DB-004 responder not_applicable em vez de usar um limite antigo.
func normSessions(rows []Row) ([]payload.TelemetrySample, error) {
	if len(rows) == 0 {
		return nil, fmt.Errorf("sqlserver.sessions: nenhuma linha (esperado ao menos o master)")
	}
	total, err := need(rows[0], "connections_total")
	if err != nil {
		return nil, err
	}
	limit, err := need(rows[0], "connections_max")
	if err != nil {
		return nil, err
	}
	usable, err := need(rows[0], "connections_usable_max")
	if err != nil {
		return nil, err
	}
	out := []payload.TelemetrySample{
		sample("db_connections_total", total, nil),
		sample("db_connections_max", limit, nil),
		sample("db_connections_usable_max", usable, nil),
	}
	for _, r := range rows {
		v, err := need(r, "active_sessions")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_active_sessions", v, dbLabel(r)))
	}
	return out, nil
}

// databaseStates: databases.sql → db_database_state por banco, em qualquer estado (DB-016). Banco sem
// estado informado não gera amostra: a falta de dado nunca vira ONLINE.
func databaseStates(dbs []Database) []payload.TelemetrySample {
	out := make([]payload.TelemetrySample, 0, len(dbs))
	for _, d := range dbs {
		if d.State < 0 {
			continue
		}
		out = append(out, sample("db_database_state", float64(d.State), map[string]string{"database": labelValue(d.Name)}))
	}
	return out
}

// normLocks: locks.sql → db_blocked_sessions por banco.
func normLocks(rows []Row) ([]payload.TelemetrySample, error) {
	out := make([]payload.TelemetrySample, 0, len(rows))
	for _, r := range rows {
		v, err := need(r, "blocked_sessions")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_blocked_sessions", v, dbLabel(r)))
	}
	return out, nil
}

// normWaits: waits.sql → db_wait_duration_ms (counter) por classe, sem as esperas ociosas.
// A soma de contadores cumulativos continua cumulativa; o reset (reinício da instância ou
// limpeza das estatísticas) é tratado na consulta, como em todo counter.
func normWaits(rows []Row) ([]payload.TelemetrySample, error) {
	byClass := map[string]float64{}
	for _, r := range rows {
		class, idle := WaitClass(str(r["wait_type"]))
		if idle {
			continue
		}
		v, err := need(r, "wait_time_ms")
		if err != nil {
			return nil, err
		}
		byClass[class] += v
	}
	classes := make([]string, 0, len(byClass))
	for c := range byClass {
		classes = append(classes, c)
	}
	sort.Strings(classes)
	out := make([]payload.TelemetrySample, 0, len(classes))
	for _, c := range classes {
		out = append(out, sample("db_wait_duration_ms", byClass[c], map[string]string{"wait_class": c}))
	}
	return out, nil
}

// sizeMetrics: coluna de database_size.sql → métrica, por banco.
var sizeMetrics = []struct{ column, metric string }{
	{"size_bytes", "db_database_size_bytes"},
	{"read_bytes", "db_io_read_bytes_total"},
	{"written_bytes", "db_io_write_bytes_total"},
	{"read_ops", "db_io_reads_total"},
	{"write_ops", "db_io_writes_total"},
	{"read_stall_ms", "db_io_read_stall_ms_total"},
	{"write_stall_ms", "db_io_write_stall_ms_total"},
}

// normDatabaseSize: database_size.sql → tamanho e contadores de disco por banco.
func normDatabaseSize(rows []Row) ([]payload.TelemetrySample, error) {
	out := make([]payload.TelemetrySample, 0, len(sizeMetrics)*len(rows))
	for _, r := range rows {
		for _, m := range sizeMetrics {
			v, err := need(r, m.column)
			if err != nil {
				return nil, err
			}
			out = append(out, sample(m.metric, v, dbLabel(r)))
		}
	}
	return out, nil
}

// DeadlockInfo é o que a sessão system_health mostrou na coleta.
type DeadlockInfo struct {
	SystemHealthRunning bool
	Reports             int       // relatórios xml_deadlock_report no ring_buffer
	Last                time.Time // horário (UTC) do relatório mais recente; zero se nenhum
}

// normDeadlocks: deadlocks.sql → db_deadlocks_total (contador da instância) e o resumo do
// system_health. O catálogo v1 não tem onde pôr o detalhe de cada deadlock; o agente registra
// no log quando aparece relatório novo (DECISIONS T-64).
func normDeadlocks(rows []Row) ([]payload.TelemetrySample, DeadlockInfo, error) {
	var info DeadlockInfo
	if len(rows) != 1 {
		return nil, info, fmt.Errorf("sqlserver.deadlocks: contador de deadlocks indisponível (%d linhas)", len(rows))
	}
	r := rows[0]
	total, err := need(r, "deadlocks_total")
	if err != nil {
		return nil, info, err
	}
	info.SystemHealthRunning = flag(r["system_health_running"])
	n, _ := num(r["deadlock_reports"])
	info.Reports = int(n)
	if t, ok := tm(r["last_deadlock_utc"]); ok {
		info.Last = t.UTC()
	}
	return []payload.TelemetrySample{sample("db_deadlocks_total", total, nil)}, info, nil
}

// qsTotals são os totais de um intervalo do Query Store numa coleta.
type qsTotals struct {
	Executions float64
	DurationUs float64
}

// parseQueryStore: query_store.sql → totais por intervalo.
func parseQueryStore(rows []Row) (map[int64]qsTotals, error) {
	out := make(map[int64]qsTotals, len(rows))
	for _, r := range rows {
		id, err := need(r, "interval_id")
		if err != nil {
			return nil, err
		}
		ex, err := need(r, "executions")
		if err != nil {
			return nil, err
		}
		dur, err := need(r, "total_duration_us")
		if err != nil {
			return nil, err
		}
		out[int64(id)] = qsTotals{Executions: ex, DurationUs: dur}
	}
	return out, nil
}

// queryStoreAverage calcula a duração média (ms) das execuções novas entre duas coletas.
// prev nil (primeira coleta do banco) ou nenhuma execução nova → ok=false: não há média a
// informar e nenhuma amostra é enviada (nada de zero inventado). Totais que diminuem (limpeza
// do Query Store) são tratados como intervalo novo.
func queryStoreAverage(prev, cur map[int64]qsTotals) (ms float64, ok bool) {
	if prev == nil {
		return 0, false
	}
	var ex, dur float64
	for id, c := range cur {
		p := prev[id]
		if c.Executions < p.Executions || c.DurationUs < p.DurationUs {
			p = qsTotals{}
		}
		ex += c.Executions - p.Executions
		dur += c.DurationUs - p.DurationUs
	}
	if ex <= 0 || dur < 0 {
		return 0, false
	}
	return dur / ex / 1000, true
}

func dbLabel(r Row) map[string]string {
	return map[string]string{"database": labelValue(str(r["database_name"]))}
}

func copyLabels(l map[string]string) map[string]string {
	out := make(map[string]string, len(l))
	for k, v := range l {
		out[k] = v
	}
	return out
}
