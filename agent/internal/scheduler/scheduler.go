// Package scheduler executa tarefas periódicas com jitter, sem sobreposição e com parada
// ordenada (graceful shutdown).
//
// Regras:
//   - a primeira execução de cada tarefa acontece após um atraso aleatório dentro de um
//     intervalo, para que vários agentes (ou vários coletores) não batam ao mesmo tempo;
//   - cada execução seguinte acontece intervalo ± jitter depois do FIM da anterior, então uma
//     tarefa lenta nunca roda em paralelo com ela mesma;
//   - cada execução recebe um contexto com timeout próprio (padrão: o intervalo);
//   - Stop cancela as esperas, deixa terminar o que está rodando até o prazo e então cancela.
package scheduler

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"
)

// Task é uma tarefa periódica.
type Task struct {
	Name     string
	Interval time.Duration
	// Timeout de cada execução; zero = o intervalo vigente (IntervalFn, se houver). Pode passar do intervalo: a
	// próxima execução só é agendada depois que esta termina.
	Timeout time.Duration
	Run     func(ctx context.Context) error
	// IntervalFn (opcional) é consultada a cada agendamento e, se devolver um valor positivo,
	// substitui Interval (ex.: intervalo de heartbeat definido pela plataforma).
	IntervalFn func() time.Duration
}

// Scheduler agenda e executa tarefas.
type Scheduler struct {
	log    *slog.Logger
	jitter float64
	rnd    func() float64 // [0,1); trocável nos testes

	mu        sync.Mutex
	tasks     []Task
	started   bool
	cancel    context.CancelFunc // cancela as esperas (para de agendar)
	runCancel context.CancelFunc // cancela as execuções em andamento (prazo do Stop vencido)
	wg        sync.WaitGroup
}

// New cria um scheduler. jitter é a fração do intervalo (0,1 = ±10 %).
func New(log *slog.Logger, jitter float64) *Scheduler {
	return &Scheduler{log: log, jitter: jitter, rnd: rand.Float64}
}

// Add registra uma tarefa. Só pode ser chamado antes de Start.
func (s *Scheduler) Add(t Task) error {
	if t.Name == "" || t.Run == nil {
		return errors.New("tarefa sem nome ou sem função")
	}
	if t.Interval <= 0 {
		return fmt.Errorf("tarefa %s: intervalo deve ser positivo", t.Name)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.started {
		return fmt.Errorf("tarefa %s: scheduler já iniciado", t.Name)
	}
	for _, o := range s.tasks {
		if o.Name == t.Name {
			return fmt.Errorf("tarefa %s registrada duas vezes", t.Name)
		}
	}
	s.tasks = append(s.tasks, t)
	return nil
}

// Start inicia todas as tarefas. As goroutines terminam quando ctx é cancelado ou Stop é chamado.
func (s *Scheduler) Start(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.started {
		return
	}
	s.started = true
	ctx, s.cancel = context.WithCancel(ctx)
	// runCtx é separado do ctx de espera: ao parar, quem está executando ganha o prazo do Stop.
	runCtx, cancelRun := context.WithCancel(context.WithoutCancel(ctx))
	s.runCancel = cancelRun
	for _, t := range s.tasks {
		s.wg.Add(1)
		go s.loop(ctx, runCtx, t)
	}
}

// Stop para de agendar, espera as execuções em andamento até o fim de ctx e, se o prazo
// vencer, cancela o contexto delas e espera que retornem. Devolve ctx.Err() se o prazo venceu.
func (s *Scheduler) Stop(ctx context.Context) error {
	s.mu.Lock()
	cancel, cancelRun := s.cancel, s.runCancel
	s.mu.Unlock()
	if cancel == nil {
		return nil
	}
	cancel()
	done := make(chan struct{})
	go func() { s.wg.Wait(); close(done) }()
	select {
	case <-done:
		cancelRun()
		return nil
	case <-ctx.Done():
		cancelRun()
		<-done
		return ctx.Err()
	}
}

// Delay calcula a espera até a próxima execução: interval ± interval*jitter.
// r deve estar em [0,1). Nunca devolve menos que 1 ms.
func Delay(interval time.Duration, jitter, r float64) time.Duration {
	if jitter <= 0 {
		return interval
	}
	spread := float64(interval) * jitter
	d := time.Duration(float64(interval) - spread + 2*spread*r)
	if d < time.Millisecond {
		return time.Millisecond
	}
	return d
}

// InitialDelay espalha a primeira execução em [0, interval*max(jitter, 0,1)).
func InitialDelay(interval time.Duration, jitter, r float64) time.Duration {
	if jitter < 0.1 {
		jitter = 0.1
	}
	return time.Duration(float64(interval) * jitter * r)
}

func (s *Scheduler) loop(waitCtx, runCtx context.Context, t Task) {
	defer s.wg.Done()
	wait := InitialDelay(t.next(), s.jitter, s.rnd())
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		select {
		case <-waitCtx.Done():
			return
		case <-timer.C:
		}
		timeout := t.Timeout
		if timeout <= 0 {
			timeout = t.next()
		}
		s.runOnce(runCtx, t, timeout)
		if waitCtx.Err() != nil {
			return
		}
		timer.Reset(Delay(t.next(), s.jitter, s.rnd()))
	}
}

func (s *Scheduler) runOnce(ctx context.Context, t Task, timeout time.Duration) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	start := time.Now()
	defer func() {
		if r := recover(); r != nil {
			s.log.Error("tarefa entrou em pânico", "task", t.Name, "panic", fmt.Sprint(r))
		}
	}()
	if err := t.Run(ctx); err != nil {
		s.log.Warn("tarefa falhou", "task", t.Name, "err", err, "duration_ms", time.Since(start).Milliseconds())
		return
	}
	s.log.Debug("tarefa concluída", "task", t.Name, "duration_ms", time.Since(start).Milliseconds())
}

func (t Task) next() time.Duration {
	if t.IntervalFn != nil {
		if d := t.IntervalFn(); d > 0 {
			return d
		}
	}
	return t.Interval
}
