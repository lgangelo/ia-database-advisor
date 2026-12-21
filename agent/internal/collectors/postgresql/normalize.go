package postgresql

import (
	"fmt"
	"sort"

	"advisor/agent/internal/payload"
)

func dbLabel(name string) map[string]string { return map[string]string{"database": labelValue(name)} }

// normSessions: sessions.sql → db_active_sessions por banco, db_connections_total, _max e
// _usable_max (limite de um login comum, sem os slots reservados: denominador da DB-004).
func normSessions(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for i, r := range rows {
		active, err := needNum(r, "active_sessions")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_active_sessions", active, dbLabel(str(r["database"]))))
		if i == 0 {
			total, err := needNum(r, "connections_total")
			if err != nil {
				return nil, err
			}
			max, err := needNum(r, "connections_max")
			if err != nil {
				return nil, err
			}
			usable, err := needNum(r, "connections_usable_max")
			if err != nil {
				return nil, err
			}
			out = append(out, sample("db_connections_total", total, nil), sample("db_connections_max", max, nil),
				sample("db_connections_usable_max", usable, nil))
		}
	}
	return out, nil
}

// normLocks: locks.sql → db_blocked_sessions por banco.
func normLocks(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		n, err := needNum(r, "blocked_sessions")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_blocked_sessions", n, dbLabel(str(r["database"]))))
	}
	return out, nil
}

// cacheTotals são os blocos somados de todos os bancos, para o cache hit ratio do intervalo.
type cacheTotals struct{ hit, read float64 }

// normStatDatabase: stat_database.sql → db_transactions_total e db_io_read_bytes_total por banco,
// db_deadlocks_total (soma da instância) e os totais de blocos para o cache hit ratio.
func normStatDatabase(rows []Row) ([]payload.TelemetrySample, cacheTotals, error) {
	var out []payload.TelemetrySample
	var deadlocks float64
	var ct cacheTotals
	for _, r := range rows {
		vals := map[string]float64{}
		for _, col := range []string{"transactions", "blks_read", "blks_hit", "read_bytes", "deadlocks"} {
			v, err := needNum(r, col)
			if err != nil {
				return nil, ct, err
			}
			vals[col] = v
		}
		l := dbLabel(str(r["database"]))
		out = append(out,
			sample("db_transactions_total", vals["transactions"], l),
			sample("db_io_read_bytes_total", vals["read_bytes"], copyLabels(l)))
		deadlocks += vals["deadlocks"]
		ct.hit += vals["blks_hit"]
		ct.read += vals["blks_read"]
	}
	if len(rows) > 0 {
		out = append(out, sample("db_deadlocks_total", deadlocks, nil))
	}
	return out, ct, nil
}

// cacheHitRatio calcula a proporção de blocos achados no shared_buffers entre duas coletas.
// Sem coleta anterior, com contadores zerados (pg_stat_reset) ou sem leitura no intervalo: nada.
func cacheHitRatio(prev *cacheTotals, cur cacheTotals) (float64, bool) {
	if prev == nil {
		return 0, false
	}
	dh, dr := cur.hit-prev.hit, cur.read-prev.read
	if dh < 0 || dr < 0 || dh+dr == 0 {
		return 0, false
	}
	return dh / (dh + dr), true
}

// normDatabaseSize: database_size.sql → db_database_size_bytes (bancos sem acesso vêm nulos).
func normDatabaseSize(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		v, ok := num(r["size_bytes"])
		if !ok {
			continue
		}
		out = append(out, sample("db_database_size_bytes", v, dbLabel(str(r["database"]))))
	}
	return out, nil
}

// stmtTotals são as chamadas e o tempo total (ms) de um banco no pg_stat_statements.
type stmtTotals struct{ calls, totalMs float64 }

func parseStatements(rows []Row) (map[string]stmtTotals, error) {
	out := map[string]stmtTotals{}
	for _, r := range rows {
		calls, err := needNum(r, "calls")
		if err != nil {
			return nil, err
		}
		total, err := needNum(r, "total_exec_ms")
		if err != nil {
			return nil, err
		}
		out[str(r["database"])] = stmtTotals{calls: calls, totalMs: total}
	}
	return out, nil
}

// statementAverages calcula a duração média (ms) por banco entre duas leituras. Sem leitura
// anterior não há média. Se os totais diminuíram (pg_stat_statements_reset ou entradas
// descartadas), vale o acumulado atual, que é todo do intervalo.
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
		c := cur[n]
		p, had := prev[n]
		dc, dt := c.calls-p.calls, c.totalMs-p.totalMs
		if !had || dc < 0 || dt < 0 {
			dc, dt = c.calls, c.totalMs
		}
		if dc <= 0 {
			continue
		}
		out = append(out, sample("db_query_duration_ms", dt/dc, dbLabel(n)))
	}
	return out
}

func needNum(r Row, col string) (float64, error) {
	v, ok := num(r[col])
	if !ok {
		return 0, fmt.Errorf("coluna %s ausente ou não numérica", col)
	}
	return v, nil
}

func copyLabels(l map[string]string) map[string]string {
	out := make(map[string]string, len(l))
	for k, v := range l {
		out[k] = v
	}
	return out
}
