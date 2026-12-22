package oracle

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// WaitClass traduz a classe de espera do Oracle (V$SYSTEM_EVENT.WAIT_CLASS) para o rótulo
// wait_class do catálogo, nas categorias já usadas pelo SQL Server. A classe Idle nunca chega aqui.
func WaitClass(oracleClass string) string {
	switch strings.ToLower(strings.TrimSpace(oracleClass)) {
	case "application":
		return "lock" // enq: TX - row lock contention e afins
	case "concurrency":
		return "latch" // latches, mutexes, buffer busy
	case "user i/o":
		return "buffer_io"
	case "system i/o":
		return "other_disk_io"
	case "commit":
		return "tran_log_io" // log file sync
	case "network":
		return "network_io"
	case "scheduler":
		return "cpu" // resmgr: cpu quantum
	}
	return "other" // Configuration, Administrative, Cluster, Queueing, Other
}

// fillDatabases emite value(nome) para todos os contêineres conhecidos, com 0 nos que não vieram.
func fillDatabases(metric string, known []string, got map[string]float64) []payload.TelemetrySample {
	names := map[string]bool{}
	for _, n := range known {
		names[n] = true
	}
	for n := range got {
		names[n] = true
	}
	sorted := make([]string, 0, len(names))
	for n := range names {
		sorted = append(sorted, n)
	}
	sort.Strings(sorted)
	out := make([]payload.TelemetrySample, 0, len(sorted))
	for _, n := range sorted {
		out = append(out, sample(metric, got[n], dbLabel(n)))
	}
	return out
}

// normSessions: sessions.sql → db_active_sessions{database}, db_connections_total e db_connections_max.
func normSessions(rows []Row, caps Capabilities) ([]payload.TelemetrySample, error) {
	active := map[string]float64{}
	total := 0.0
	for _, r := range rows {
		a, err := need(r, "active")
		if err != nil {
			return nil, err
		}
		n, err := need(r, "connections")
		if err != nil {
			return nil, err
		}
		active[str(r["database"])] += a
		total += n
	}
	out := fillDatabases("db_active_sessions", caps.Databases, active)
	out = append(out, sample("db_connections_total", total, nil))
	if caps.SessionsMax > 0 {
		out = append(out, sample("db_connections_max", float64(caps.SessionsMax), nil))
	}
	return out, nil
}

// normLocks: locks.sql → db_blocked_sessions{database}.
func normLocks(rows []Row, caps Capabilities) ([]payload.TelemetrySample, error) {
	blocked := map[string]float64{}
	for _, r := range rows {
		b, err := need(r, "blocked")
		if err != nil {
			return nil, err
		}
		blocked[str(r["database"])] += b
	}
	return fillDatabases("db_blocked_sessions", caps.Databases, blocked), nil
}

// waitClasses: todas as classes que o Oracle pode gerar, emitidas sempre (contador com 0).
var waitClasses = []string{"lock", "latch", "buffer_io", "other_disk_io", "tran_log_io", "network_io", "cpu", "other"}

// normWaits: waits.sql → db_wait_duration_ms{wait_class} (contador desde o início da instância).
func normWaits(rows []Row) ([]payload.TelemetrySample, error) {
	by := map[string]float64{}
	for _, r := range rows {
		ms, err := need(r, "time_waited_ms")
		if err != nil {
			return nil, err
		}
		by[WaitClass(str(r["wait_class"]))] += ms
	}
	out := make([]payload.TelemetrySample, 0, len(waitClasses))
	for _, c := range waitClasses {
		out = append(out, sample("db_wait_duration_ms", by[c], map[string]string{"wait_class": c}))
	}
	return out, nil
}

// sysTotals são os contadores de sysstat.sql.
type sysTotals struct {
	at                          time.Time
	logical, physical, cpuCenti float64
}

// normSysstat: sysstat.sql → db_deadlocks_total e os totais para cache e CPU.
func normSysstat(rows []Row, at time.Time) ([]payload.TelemetrySample, sysTotals, float64, error) {
	v := map[string]float64{}
	for _, r := range rows {
		x, err := need(r, "value")
		if err != nil {
			return nil, sysTotals{}, 0, err
		}
		v[str(r["name"])] = x
	}
	for _, k := range []string{"session logical reads", "physical reads", "enqueue deadlocks", "CPU used by this session"} {
		if _, ok := v[k]; !ok {
			return nil, sysTotals{}, 0, fmt.Errorf("estatística %q ausente em V$SYSSTAT", k)
		}
	}
	t := sysTotals{at: at, logical: v["session logical reads"], cpuCenti: v["CPU used by this session"],
		physical: v["physical reads"] - v["physical reads direct"] - v["physical reads direct (lob)"]}
	return []payload.TelemetrySample{sample("db_deadlocks_total", v["enqueue deadlocks"], nil)}, t, v["NUM_CPUS"], nil
}

// sysRatios calcula o acerto de cache e o uso de CPU do intervalo. Contadores que diminuíram
// (instância reiniciada) ou intervalo sem leitura não geram amostra.
func sysRatios(prev *sysTotals, cur sysTotals, cpus float64) []payload.TelemetrySample {
	if prev == nil {
		return nil
	}
	var out []payload.TelemetrySample
	dl, dp := cur.logical-prev.logical, cur.physical-prev.physical
	if dl > 0 && dp >= 0 && dp <= dl {
		out = append(out, sample("db_cache_hit_ratio", 1-dp/dl, nil))
	}
	wall := cur.at.Sub(prev.at).Seconds()
	dc := cur.cpuCenti - prev.cpuCenti
	if wall > 0 && cpus > 0 && dc >= 0 {
		out = append(out, sample("db_cpu_usage_ratio", min(dc/100/(wall*cpus), 1), nil))
	}
	return out
}

// normConSysstat: con_sysstat.sql → transações e bytes lidos e gravados por contêiner.
func normConSysstat(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		l := dbLabel(str(r["database"]))
		for _, m := range []struct{ col, metric string }{
			{"transactions", "db_transactions_total"}, {"read_bytes", "db_io_read_bytes_total"}, {"write_bytes", "db_io_write_bytes_total"},
		} {
			v, err := need(r, m.col)
			if err != nil {
				return nil, err
			}
			out = append(out, sample(m.metric, v, map[string]string{"database": l["database"]}))
		}
	}
	return out, nil
}

// normDatabaseSize: database_size.sql → db_database_size_bytes{database}.
func normDatabaseSize(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		v, err := need(r, "size_bytes")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_database_size_bytes", v, dbLabel(str(r["database"]))))
	}
	return out, nil
}

// normTablespaces: tablespaces.sql → uso e bytes usados por tablespace (top N por contêiner).
func normTablespaces(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		pct, err := need(r, "used_percent")
		if err != nil {
			return nil, err
		}
		used, err := need(r, "used_bytes")
		if err != nil {
			return nil, err
		}
		l := func() map[string]string {
			// contents="permanent" marca a série: o script só traz tablespaces PERMANENT, e a DB-012
			// avalia só séries com esse rótulo (um agente antigo mandava TEMP e UNDO juntos).
			return map[string]string{"database": labelValue(str(r["database"])), "tablespace": labelValue(str(r["tablespace_name"])),
				"contents": "permanent"}
		}
		out = append(out, sample("db_tablespace_used_ratio", min(max(pct/100, 0), 1), l()), sample("db_tablespace_used_bytes", used, l()))
	}
	if p := collect.ValidateCardinality(out); len(p) > 0 {
		return nil, fmt.Errorf("acima do teto de séries por banco: %s", strings.Join(p, "; "))
	}
	return out, nil
}

// stmtTotals são os acumulados de statements.sql por contêiner.
type stmtTotals struct{ calls, totalMs float64 }

func parseStatements(rows []Row) (map[string]stmtTotals, error) {
	out := map[string]stmtTotals{}
	for _, r := range rows {
		calls, err := need(r, "calls")
		if err != nil {
			return nil, err
		}
		total, err := need(r, "total_exec_ms")
		if err != nil {
			return nil, err
		}
		out[str(r["database"])] = stmtTotals{calls, total}
	}
	return out, nil
}

// statementAverages: duração média por contêiner no intervalo. Os totais de V$SQLSTATS caem
// quando cursores saem do shared pool: intervalo com queda não gera média.
func statementAverages(prev, cur map[string]stmtTotals) []payload.TelemetrySample {
	if prev == nil {
		return nil
	}
	names := make([]string, 0, len(cur))
	for n := range cur {
		names = append(names, n)
	}
	sort.Strings(names)
	var out []payload.TelemetrySample
	for _, n := range names {
		c, p := cur[n], prev[n]
		dc, dt := c.calls-p.calls, c.totalMs-p.totalMs
		if _, had := prev[n]; !had || dc <= 0 || dt < 0 {
			continue
		}
		out = append(out, sample("db_query_duration_ms", dt/dc, dbLabel(n)))
	}
	return out
}

// parseQueryStats: query_stats.sql → acumulados por (contêiner, SQL_ID).
func parseQueryStats(rows []Row) (map[collect.QueryKey]collect.QueryTotals, error) {
	out := make(map[collect.QueryKey]collect.QueryTotals, len(rows))
	for _, r := range rows {
		t := collect.QueryTotals{HasCPU: true}
		var err error
		for _, f := range []struct {
			col string
			dst *float64
		}{{"calls", &t.Calls}, {"total_elapsed_ms", &t.TimeMs}, {"total_cpu_ms", &t.CPUMs}, {"logical_reads", &t.Reads}} {
			if *f.dst, err = need(r, f.col); err != nil {
				return nil, err
			}
		}
		out[collect.QueryKey{Database: str(r["database"]), ID: str(r["query_id"])}] = t
	}
	return out, nil
}
