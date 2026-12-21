package collect

import (
	"cmp"
	"slices"

	"advisor/agent/internal/payload"
)

// QueryCandidatesPerDatabase: quantas consultas por banco os scripts de estatística por consulta
// trazem (as de maior tempo acumulado). Desse grupo o agente envia só as ObjectSeriesPerDatabase
// de maior tempo no intervalo (T-101).
const QueryCandidatesPerDatabase = 100

// QueryKey identifica uma consulta por um id estável do motor (queryid, query_hash), nunca pelo texto.
type QueryKey struct{ Database, ID string }

// QueryTotals são os acumulados de uma consulta desde que entrou nas estatísticas do motor.
type QueryTotals struct {
	Calls, TimeMs, CPUMs, Reads float64
	HasCPU                      bool
}

// QueryDeltas compara duas leituras e devolve, por banco, as ObjectSeriesPerDatabase consultas de
// maior tempo no intervalo: execuções no intervalo e médias por execução de duração, CPU (se o
// motor mede) e leituras lógicas. Sem leitura anterior não há delta. Consulta nova (sem base) ou
// cujos acumulados diminuíram (reset, plano descartado do cache) fica de fora até a próxima leitura.
func QueryDeltas(prev, cur map[QueryKey]QueryTotals) []payload.TelemetrySample {
	if prev == nil {
		return nil
	}
	type delta struct {
		key QueryKey
		d   QueryTotals
	}
	byDB := map[string][]delta{}
	for k, c := range cur {
		p, ok := prev[k]
		if !ok || c.Calls < p.Calls || c.TimeMs < p.TimeMs || c.Reads < p.Reads || c.CPUMs < p.CPUMs {
			continue
		}
		d := QueryTotals{Calls: c.Calls - p.Calls, TimeMs: c.TimeMs - p.TimeMs, CPUMs: c.CPUMs - p.CPUMs, Reads: c.Reads - p.Reads, HasCPU: c.HasCPU}
		if d.Calls <= 0 {
			continue
		}
		byDB[k.Database] = append(byDB[k.Database], delta{k, d})
	}
	dbs := make([]string, 0, len(byDB))
	for db := range byDB {
		dbs = append(dbs, db)
	}
	slices.Sort(dbs)
	var out []payload.TelemetrySample
	for _, db := range dbs {
		ds := byDB[db]
		slices.SortFunc(ds, func(a, b delta) int {
			return cmp.Or(cmp.Compare(b.d.TimeMs, a.d.TimeMs), cmp.Compare(a.key.ID, b.key.ID))
		})
		for _, x := range ds[:min(len(ds), ObjectSeriesPerDatabase)] {
			l := func() map[string]string {
				return map[string]string{"database": LabelValue(db), "query_id": LabelValue(x.key.ID)}
			}
			out = append(out,
				Sample("db_statement_executions", x.d.Calls, l()),
				Sample("db_statement_duration_ms", x.d.TimeMs/x.d.Calls, l()),
				Sample("db_statement_logical_reads", x.d.Reads/x.d.Calls, l()))
			if x.d.HasCPU {
				out = append(out, Sample("db_statement_cpu_ms", x.d.CPUMs/x.d.Calls, l()))
			}
		}
	}
	return out
}
