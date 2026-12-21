package sqlserver

import (
	"fmt"
	"strings"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// Métricas por objeto: os scripts trazem só o top N por banco (collect.ObjectSeriesPerDatabase,
// T-99) e a ingestão recusa o excedente.

// tableFromStatement tira o nome "schema.tabela" da coluna statement das DMVs de índice ausente
// ("[banco].[schema].[tabela]", com "]]" para "]" dentro do nome).
func tableFromStatement(stmt string) string {
	var parts []string
	for s := strings.TrimSpace(stmt); s != ""; {
		if s[0] == '.' {
			s = s[1:]
			continue
		}
		if s[0] != '[' {
			i := strings.IndexByte(s, '.')
			if i < 0 {
				parts, s = append(parts, s), ""
			} else {
				parts, s = append(parts, s[:i]), s[i:]
			}
			continue
		}
		var b strings.Builder
		i := 1
		for i < len(s) {
			if s[i] == ']' {
				if i+1 < len(s) && s[i+1] == ']' {
					b.WriteByte(']')
					i += 2
					continue
				}
				break
			}
			b.WriteByte(s[i])
			i++
		}
		parts = append(parts, b.String())
		s = s[min(i+1, len(s)):]
	}
	if len(parts) > 2 {
		parts = parts[len(parts)-2:]
	}
	return strings.Join(parts, ".")
}

// normMissingIndexes: missing_indexes.sql → usos e maior ganho estimado dos índices ausentes por
// tabela (DB-008).
func normMissingIndexes(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		uses, err := need(r, "uses")
		if err != nil {
			return nil, err
		}
		impact, err := need(r, "max_impact")
		if err != nil {
			return nil, err
		}
		l := map[string]string{"database": labelValue(str(r["database_name"])), "table": labelValue(tableFromStatement(str(r["table_statement"])))}
		out = append(out, sample("db_table_missing_index_uses_total", uses, l),
			sample("db_table_missing_index_impact_ratio", min(max(impact/100, 0), 1), map[string]string{"database": l["database"], "table": l["table"]}))
	}
	if p := collect.ValidateCardinality(out); len(p) > 0 {
		return nil, fmt.Errorf("acima do teto de séries por banco: %s", strings.Join(p, "; "))
	}
	return out, nil
}

// TableFromStatement exporta tableFromStatement para os testes.
func TableFromStatement(stmt string) string { return tableFromStatement(stmt) }
