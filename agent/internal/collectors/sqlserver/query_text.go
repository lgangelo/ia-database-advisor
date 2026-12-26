package sqlserver

import (
	"context"
	"strings"

	"advisor/agent/internal/collectors/querytext"
	"advisor/agent/internal/sqltext"
)

// CollectorQueryText é o script do texto das consultas (D-25, T-178). Não é um coletor de métricas:
// fica fora dos ciclos e do heartbeat.
const CollectorQueryText = "sqlserver.query_text"

func (c *Collector) queryTextSender(allowed func() string) *querytext.Sender {
	return &querytext.Sender{
		Engine:  sqltext.SQLServer,
		Ref:     c.ref,
		Allowed: allowed,
		Read:    c.readQueryTexts,
		Code:    func(err error) string { code, _ := Classify(err); return code },
		Log:     c.log,
		Now:     c.now,
	}
}

func (c *Collector) readQueryTexts(ctx context.Context, ids string) ([]querytext.Raw, error) {
	rows, err := c.q.Query(ctx, "", strings.ReplaceAll(c.scripts[CollectorQueryText].Text, querytext.Placeholder, ids))
	if err != nil {
		return nil, err
	}
	out := make([]querytext.Raw, 0, len(rows))
	for _, r := range rows {
		out = append(out, querytext.Raw{ID: str(r["query_id"]), Text: str(r["sql_text"])})
	}
	return out, nil
}
