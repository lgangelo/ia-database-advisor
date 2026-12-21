package postgresql

import (
	"fmt"
	"strings"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// Métricas por objeto (tabela, índice, consulta): os scripts trazem só o top N por banco
// (collect.ObjectSeriesPerDatabase, T-99) e a ingestão recusa o excedente.

func tableLabels(r Row) map[string]string {
	return map[string]string{"database": labelValue(str(r["database"])), "table": labelValue(str(r["table_name"]))}
}

// normTableStats: table_stats.sql → db_table_stats_modified_rows, db_table_live_rows e
// db_table_stats_age_ms (só quando a tabela já foi analisada) por tabela (DB-009).
func normTableStats(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		mod, err := needNum(r, "modified_rows")
		if err != nil {
			return nil, err
		}
		live, err := needNum(r, "live_rows")
		if err != nil {
			return nil, err
		}
		l := tableLabels(r)
		out = append(out, sample("db_table_stats_modified_rows", mod, l), sample("db_table_live_rows", live, l))
		if age, ok := num(r["stats_age_ms"]); ok {
			out = append(out, sample("db_table_stats_age_ms", max(age, 0), l))
		}
	}
	if p := collect.ValidateCardinality(out); len(p) > 0 {
		return nil, errCardinality(p)
	}
	return out, nil
}

// errCardinality: o script devolveu mais objetos que o teto (erro de programação do script).
func errCardinality(p []string) error {
	return fmt.Errorf("acima do teto de séries por banco: %s", strings.Join(p, "; "))
}

// normTableScans: table_scans.sql → varreduras sequenciais, linhas lidas por elas, buscas por
// índice e índices comuns sem uso, por tabela (DB-008).
func normTableScans(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		l := tableLabels(r)
		for _, m := range []struct{ col, metric string }{
			{"seq_scans", "db_table_seq_scans_total"},
			{"seq_rows_read", "db_table_seq_rows_read_total"},
			{"index_scans", "db_table_index_scans_total"},
			{"unused_indexes", "db_table_unused_indexes"},
		} {
			v, err := needNum(r, m.col)
			if err != nil {
				return nil, err
			}
			out = append(out, sample(m.metric, v, copyLabels(l)))
		}
	}
	if p := collect.ValidateCardinality(out); len(p) > 0 {
		return nil, errCardinality(p)
	}
	return out, nil
}

// parseQueryStats: query_stats.sql → acumulados por (banco, queryid).
func parseQueryStats(rows []Row) (map[collect.QueryKey]collect.QueryTotals, error) {
	out := make(map[collect.QueryKey]collect.QueryTotals, len(rows))
	for _, r := range rows {
		var t collect.QueryTotals
		var err error
		if t.Calls, err = needNum(r, "calls"); err != nil {
			return nil, err
		}
		if t.TimeMs, err = needNum(r, "total_exec_ms"); err != nil {
			return nil, err
		}
		if t.Reads, err = needNum(r, "logical_reads"); err != nil {
			return nil, err
		}
		out[collect.QueryKey{Database: str(r["database"]), ID: str(r["query_id"])}] = t
	}
	return out, nil
}
