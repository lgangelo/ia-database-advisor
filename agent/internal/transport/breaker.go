package transport

import (
	"errors"
	"sync"
	"time"
)

// ErrCircuitOpen: o circuito está aberto; nada é enviado até o fim do resfriamento.
var ErrCircuitOpen = errors.New("circuito aberto: plataforma indisponível, aguardando para tentar de novo")

// State é o estado do circuit breaker.
type State int

const (
	// Closed: envia normalmente.
	Closed State = iota
	// Open: não envia até o fim do resfriamento.
	Open
	// HalfOpen: deixa passar uma tentativa de teste.
	HalfOpen
)

func (s State) String() string {
	switch s {
	case Closed:
		return "closed"
	case Open:
		return "open"
	default:
		return "half-open"
	}
}

// Breaker é um circuit breaker por falhas consecutivas.
//
// Closed → (Failures falhas seguidas) → Open → (Cooldown) → HalfOpen → sucesso: Closed;
// falha: Open de novo, com resfriamento dobrado (até MaxCooldown). Assim o agente não insiste
// numa plataforma fora do ar e volta sozinho quando ela retorna.
type Breaker struct {
	failures    int
	cooldown    time.Duration
	maxCooldown time.Duration
	now         func() time.Time

	mu          sync.Mutex
	state       State
	consecutive int
	openedAt    time.Time
	current     time.Duration // resfriamento em vigor
	probing     bool          // já há uma tentativa de teste em HalfOpen
}

// NewBreaker cria o breaker. now pode ser nil (relógio real).
func NewBreaker(failures int, cooldown time.Duration, now func() time.Time) *Breaker {
	if now == nil {
		now = time.Now
	}
	if failures < 1 {
		failures = 1
	}
	return &Breaker{failures: failures, cooldown: cooldown, maxCooldown: 20 * cooldown, now: now, current: cooldown}
}

// Allow informa se uma tentativa pode ser feita agora.
func (b *Breaker) Allow() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch b.state {
	case Open:
		if b.now().Sub(b.openedAt) < b.current {
			return ErrCircuitOpen
		}
		b.state = HalfOpen
		b.probing = true
		return nil
	case HalfOpen:
		if b.probing {
			return ErrCircuitOpen
		}
		b.probing = true
		return nil
	default:
		return nil
	}
}

// Success registra uma resposta da plataforma (inclusive recusa definitiva: ela está viva).
func (b *Breaker) Success() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.state = Closed
	b.consecutive = 0
	b.probing = false
	b.current = b.cooldown
}

// Release devolve uma permissão de Allow que não chegou a virar envio (fila vazia, parada do
// agente). Não muda a contagem de falhas; em HalfOpen libera a próxima tentativa de teste.
func (b *Breaker) Release() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.probing = false
}

// Failure registra uma falha que merece nova tentativa (rede, 5xx, 429).
func (b *Breaker) Failure() {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch b.state {
	case HalfOpen:
		b.current = min(b.current*2, b.maxCooldown)
		b.open()
	default:
		b.consecutive++
		if b.consecutive >= b.failures {
			b.open()
		}
	}
}

// Trip abre o circuito na hora, com o resfriamento máximo (ex.: credencial recusada).
func (b *Breaker) Trip() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.current = b.maxCooldown
	b.open()
}

func (b *Breaker) open() {
	b.state = Open
	b.openedAt = b.now()
	b.probing = false
}

// State devolve o estado atual (para log e heartbeat).
func (b *Breaker) State() State {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.state
}
