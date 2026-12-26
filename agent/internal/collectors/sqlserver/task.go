package sqlserver

import (
	"context"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/scheduler"
)

// Sink recebe os lotes prontos (buffer.Store implementa).
type Sink interface {
	Enqueue(ctx context.Context, it buffer.Item) (dropped int, err error)
}

// MinSlowInterval é o piso do ciclo lento (tamanho dos bancos e Query Store).
const MinSlowInterval = 5 * time.Minute

// Tasks devolve as tarefas do scheduler desta instância: o ciclo rápido no intervalo pedido e
// o lento em max(intervalo, 5 min). Cada execução vira um lote de telemetria no buffer.
// current (opcional) é consultada a cada agendamento e substitui interval (config remota, E09-05).
func (c *Collector) Tasks(sink Sink, agentVersion string, interval time.Duration, current func() time.Duration) []scheduler.Task {
	slow := max(interval, MinSlowInterval)
	fast := scheduler.Task{Name: "sqlserver.fast/" + c.ref, Interval: interval, IntervalFn: current}
	fast.Run = func(ctx context.Context) error {
		items := c.CollectFast(ctx)
		return c.emit(ctx, sink, agentVersion, items, c.blockingSnapshot(ctx, items))
	}
	slowTask := scheduler.Task{Name: "sqlserver.slow/" + c.ref, Interval: slow, IntervalFn: collect.SlowInterval(current, MinSlowInterval)}
	slowTask.Run = func(ctx context.Context) error {
		items := c.CollectSlow(ctx)
		if err := c.emit(ctx, sink, agentVersion, items, nil); err != nil {
			return err
		}
		c.texts.Send(ctx, sink, agentVersion, items)
		return nil
	}
	return []scheduler.Task{fast, slowTask}
}

func (c *Collector) emit(ctx context.Context, sink Sink, agentVersion string, items []payload.TelemetryItem, blocking *payload.BlockingSnapshot) error {
	if len(items) == 0 {
		return nil
	}
	batch, err := payload.NewTelemetryBatch(c.now(), agentVersion, items)
	if err != nil {
		return err
	}
	if blocking != nil {
		batch.Blocking = []payload.BlockingSnapshot{*blocking}
	}
	it, err := payload.ToItem(batch)
	if err != nil {
		return err
	}
	dropped, err := sink.Enqueue(ctx, it)
	if err != nil {
		return err
	}
	if dropped > 0 {
		c.log.Warn("buffer cheio: lotes antigos descartados para caber a coleta nova", "dropped", dropped)
	}
	return nil
}
