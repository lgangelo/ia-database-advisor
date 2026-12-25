package postgresql

import (
	"context"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// CollectorBlocking é o script de quem causa o bloqueio (T-123). Não é um coletor de métricas:
// fica fora dos ciclos e do heartbeat.
const CollectorBlocking = "postgresql.blocking"

// blockingSnapshot descobre quem segura as sessões bloqueadas. Só com a opção ligada na config
// remota e com bloqueio na coleta de locks. Falha aqui é só um aviso: as métricas seguem.
func (c *Collector) blockingSnapshot(ctx context.Context, items []payload.TelemetryItem) *payload.BlockingSnapshot {
	if c.blocking == nil || !c.blocking() || !collect.HasBlocked(items) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, collect.BlockingTimeout)
	defer cancel()
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, CollectorBlocking, nil)
	var sessions []payload.BlockingSession
	if err == nil {
		sessions, err = normBlocking(rows)
	}
	if err != nil {
		code, _ := Classify(err)
		c.log.Warn("não foi possível identificar quem causa o bloqueio; as métricas seguem", "instance_ref", c.ref,
			"collector", CollectorBlocking, "code", code, "err", RedactSQL(err.Error()))
		return nil
	}
	return collect.NewBlockingSnapshot(c.ref, at, sessions)
}

// normBlocking: blocking.sql → uma sessão por origem. O script já devolve só a origem da cadeia.
func normBlocking(rows []Row) ([]payload.BlockingSession, error) {
	var out []payload.BlockingSession
	for _, r := range rows {
		n, err := needNum(r, "blocked_count")
		if err != nil {
			return nil, err
		}
		s := payload.BlockingSession{
			User:              collect.ClientText(str(r["user_name"])),
			Program:           collect.ClientText(str(r["program"])),
			TransactionOpenMs: collect.OpenMs(r["transaction_open_ms"]),
			IdleInTransaction: collect.OptFlag(r["idle_in_transaction"]),
			BlockedCount:      int(n),
		}
		if id := str(r["session_id"]); id != "" {
			s.SessionID = &id
		}
		out = append(out, s)
	}
	return out, nil
}
