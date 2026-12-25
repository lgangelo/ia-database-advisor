package sqlserver

import (
	"context"
	"strconv"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// CollectorBlocking é o script de quem causa o bloqueio (T-123). Não é um coletor de métricas:
// fica fora dos ciclos e do heartbeat.
const CollectorBlocking = "sqlserver.blocking"

// blockingSnapshot descobre quem segura as sessões bloqueadas. Só com a opção ligada na config
// remota e com bloqueio na coleta de locks. Falha aqui é só um aviso: as métricas seguem.
func (c *Collector) blockingSnapshot(ctx context.Context, items []payload.TelemetryItem) *payload.BlockingSnapshot {
	if c.blocking == nil || !c.blocking() || !collect.HasBlocked(items) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, collect.BlockingTimeout)
	defer cancel()
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, CollectorBlocking, "")
	var sessions []payload.BlockingSession
	if err == nil {
		sessions, err = normBlocking(rows)
	}
	if err != nil {
		code, _ := Classify(err)
		c.log.Warn("não foi possível identificar quem causa o bloqueio; as métricas seguem", "instance_ref", c.ref,
			"collector", CollectorBlocking, "code", code, "err", err)
		return nil
	}
	return collect.NewBlockingSnapshot(c.ref, at, sessions)
}

// normBlocking: blocking.sql (uma linha por espera) → a origem de cada cadeia, com quantas
// sessões ela segura. blocker negativo (-2) = transação distribuída órfã, sem sessão.
func normBlocking(rows []Row) ([]payload.BlockingSession, error) {
	edges := make([]collect.BlockEdge, 0, len(rows))
	info := map[int64]Row{}
	for _, r := range rows {
		w, err := need(r, "waiter")
		if err != nil {
			return nil, err
		}
		b, err := need(r, "blocker")
		if err != nil {
			return nil, err
		}
		edges = append(edges, collect.BlockEdge{Waiter: int64(w), Blocker: int64(b)})
		info[int64(b)] = r
	}
	var out []payload.BlockingSession
	for root, n := range collect.RootBlockers(edges) {
		r := info[root]
		s := payload.BlockingSession{
			User:              collect.ClientText(str(r["login_name"])),
			Program:           collect.ClientText(str(r["program_name"])),
			TransactionOpenMs: collect.OpenMs(r["transaction_open_ms"]),
			IdleInTransaction: collect.OptFlag(r["idle_in_transaction"]),
			BlockedCount:      n,
		}
		if root > 0 {
			id := strconv.FormatInt(root, 10)
			s.SessionID = &id
		}
		out = append(out, s)
	}
	return out, nil
}
