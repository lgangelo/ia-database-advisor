package transport

import (
	"context"
	"log/slog"
	"math/rand/v2"
	"time"

	"advisor/agent/internal/buffer"
)

// Backoff calcula a espera entre tentativas de um mesmo lote: exponencial a partir de Base,
// limitada a Max, com "equal jitter" (metade fixa + metade aleatória) para espalhar os
// reenvios de muitos agentes depois de uma queda da plataforma.
type Backoff struct {
	Base time.Duration
	Max  time.Duration
}

// Next devolve a espera depois da tentativa número attempt (0 = primeira falha).
// r em [0,1). Um Retry-After maior que o calculado é respeitado (limitado a 1 h).
func (b Backoff) Next(attempt int, retryAfter time.Duration, r float64) time.Duration {
	d := b.Max
	if attempt < 30 {
		if exp := b.Base << attempt; exp > 0 && exp < b.Max {
			d = exp
		}
	}
	d = d/2 + time.Duration(r*float64(d/2))
	if retryAfter > d {
		d = min(retryAfter, time.Hour)
	}
	return d
}

// Queue é o que o forwarder precisa do buffer (buffer.Store implementa).
type Queue interface {
	Ready(ctx context.Context, limit int) ([]buffer.Item, error)
	Ack(ctx context.Context, id string) error
	Retry(ctx context.Context, id string, next time.Time) error
	Reject(ctx context.Context, id string) error
}

// Sender envia um lote (Client implementa).
type Sender interface {
	Send(ctx context.Context, it buffer.Item, path string) Result
}

// Forwarder drena o buffer para a plataforma.
type Forwarder struct {
	Queue     Queue
	Sender    Sender
	Router    Router
	Breaker   *Breaker
	Backoff   Backoff
	Log       *slog.Logger
	BatchSize int
	Now       func() time.Time
	Rand      func() float64

	// OnDelivered (opcional) recebe cada lote entregue com a resposta da plataforma.
	OnDelivered func(it buffer.Item, res Result)
	// Allow (opcional) é conferida logo antes do envio. false: o lote é apagado do buffer sem sair.
	Allow func(it buffer.Item) bool
	// Optional são os tipos de um recurso que a plataforma pode desligar. Se ela responder
	// FeatureLockedCode, só o lote é descartado: não é problema de credencial, e suspender os
	// envios seguraria também os lotes dos bancos.
	Optional map[string]bool
}

// FeatureLockedCode é o código do 403 de recurso desligado para a organização.
const FeatureLockedCode = entitlementPrefix + "FEATURE_LOCKED"

// ReadOnlyCode é o código do 403 quando a assinatura está suspensa, cancelada ou com o teste
// encerrado: a plataforma fica só para consulta e não recebe coleta.
const ReadOnlyCode = entitlementPrefix + "READ_ONLY"

// entitlementPrefix marca as recusas por assinatura ou plano; não são problema de credencial.
const entitlementPrefix = "ENTITLEMENT_"

// FlushStats resume uma rodada de envio.
type FlushStats struct {
	Delivered, Rejected, Deferred int
}

// Flush envia os lotes prontos, do mais antigo para o mais novo. Para na primeira falha que
// pede nova tentativa (preserva a ordem e não insiste numa plataforma com problema) e quando
// o circuito está aberto. Lotes nunca são descartados por falha de rede: só por recusa
// definitiva da plataforma (ou pelos limites do próprio buffer).
func (f *Forwarder) Flush(ctx context.Context) (FlushStats, error) {
	var st FlushStats
	now, rnd := f.Now, f.Rand
	if now == nil {
		now = time.Now
	}
	if rnd == nil {
		rnd = rand.Float64
	}
	batch := f.BatchSize
	if batch <= 0 {
		batch = 20
	}
	// Registros no buffer não podem se perder porque o envio foi cancelado.
	bk := context.WithoutCancel(ctx)
	if err := f.Breaker.Allow(); err != nil {
		return st, nil // circuito aberto: nada a fazer nesta rodada
	}
	items, err := f.Queue.Ready(ctx, batch)
	if err != nil {
		f.Breaker.Release() // o problema é local, não da plataforma
		return st, err
	}
	if len(items) == 0 {
		f.Breaker.Release()
		return st, nil
	}
	for i, it := range items {
		if i > 0 {
			if err := f.Breaker.Allow(); err != nil {
				return st, nil
			}
		}
		if ctx.Err() != nil {
			f.Breaker.Release()
			return st, ctx.Err()
		}
		if f.Allow != nil && !f.Allow(it) {
			f.Breaker.Release()
			f.Log.Info("lote não autorizado; apagado do buffer sem envio", "kind", it.Kind, "batch_id", it.ID)
			if err := f.Queue.Ack(bk, it.ID); err != nil {
				return st, err
			}
			st.Rejected++
			continue
		}
		path, ok := f.Router.Path(it.Kind)
		if !ok {
			// Tipo sem rota (agente mais novo que a plataforma?): guarda e tenta bem depois.
			f.Log.Warn("lote sem rota conhecida; mantido no buffer", "kind", it.Kind, "batch_id", it.ID)
			_ = f.Queue.Retry(bk, it.ID, now().Add(f.Backoff.Max))
			f.Breaker.Release()
			st.Deferred++
			continue
		}
		res := f.Sender.Send(ctx, it, path)
		if res.Class == Unauthorized && res.Code == FeatureLockedCode && f.Optional[it.Kind] {
			res.Class = Rejected
		}
		switch res.Class {
		case Delivered:
			f.Breaker.Success()
			if err := f.Queue.Ack(bk, it.ID); err != nil {
				return st, err
			}
			st.Delivered++
			if f.OnDelivered != nil {
				f.OnDelivered(it, res)
			}
		case Rejected:
			f.Breaker.Success()
			f.Log.Warn("plataforma recusou o lote; descartado", "kind", it.Kind, "batch_id", it.ID, "status", res.Status, "code", res.Code)
			if err := f.Queue.Reject(bk, it.ID); err != nil {
				return st, err
			}
			st.Rejected++
		case Unauthorized:
			f.Breaker.Trip()
			f.Log.Error(UnauthorizedMessage(res), "status", res.Status, "code", res.Code)
			_ = f.Queue.Retry(bk, it.ID, now().Add(f.Backoff.Max))
			st.Deferred++
			return st, nil
		default: // Retry
			if ctx.Err() != nil {
				// parada do agente ou prazo da tarefa: não é falha da plataforma, e o lote
				// continua no buffer sem contar tentativa
				f.Breaker.Release()
				return st, ctx.Err()
			}
			f.Breaker.Failure()
			wait := f.Backoff.Next(it.Attempts, res.RetryAfter, rnd())
			f.Log.Warn("envio falhou; nova tentativa agendada",
				"kind", it.Kind, "batch_id", it.ID, "status", res.Status, "attempt", it.Attempts+1,
				"retry_in_ms", wait.Milliseconds(), "err", res.Err, "circuit", f.Breaker.State().String())
			if err := f.Queue.Retry(bk, it.ID, now().Add(wait)); err != nil {
				return st, err
			}
			st.Deferred++
			return st, nil
		}
	}
	return st, nil
}

// UnauthorizedMessage explica um 401/403 do Agent Gateway em pt-BR.
func UnauthorizedMessage(res Result) string {
	switch res.Code {
	case "AGENT_REVOKED":
		return "agente revogado no app; envios suspensos (dados mantidos no buffer). Gere um comando novo e refaça a instalação"
	case "AGENT_CLOCK_SKEW":
		return "relógio do servidor diverge do da plataforma em mais de 5 minutos; ajuste o NTP. Envios pausados, dados mantidos"
	case "AGENT_REPLAY":
		return "plataforma recusou requisição repetida (nonce); envios pausados, dados mantidos"
	case ReadOnlyCode:
		return "assinatura suspensa ou encerrada: a plataforma não recebe coletas. Peça ao proprietário da organização para regularizar em Configurações, Assinatura. A credencial está certa, não reinstale o agente; envios pausados, dados mantidos no buffer"
	case FeatureLockedCode:
		return "recurso não liberado para a organização; envios pausados, dados mantidos no buffer. A credencial está certa, não reinstale o agente"
	default:
		return "plataforma recusou a credencial do agente; envios pausados, dados mantidos no buffer"
	}
}
