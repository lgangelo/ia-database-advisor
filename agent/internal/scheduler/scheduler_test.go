package scheduler

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"
)

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestDelayStaysWithinJitterBounds(t *testing.T) {
	interval := 60 * time.Second
	for _, r := range []float64{0, 0.25, 0.5, 0.999999} {
		d := Delay(interval, 0.1, r)
		if d < 54*time.Second || d > 66*time.Second {
			t.Fatalf("r=%v: %s fora de 60s ± 10%%", r, d)
		}
	}
	if Delay(interval, 0, 0.7) != interval {
		t.Fatal("sem jitter o atraso deve ser o intervalo")
	}
	if Delay(time.Millisecond, 0.5, 0) < time.Millisecond {
		t.Fatal("atraso mínimo de 1 ms")
	}
}

func TestInitialDelaySpreadsFirstRun(t *testing.T) {
	if InitialDelay(time.Minute, 0.1, 0) != 0 {
		t.Fatal("r=0 deve começar na hora")
	}
	d := InitialDelay(time.Minute, 0.1, 0.999)
	if d <= 0 || d >= 6*time.Second {
		t.Fatalf("primeira execução fora de [0, 6s): %s", d)
	}
	// jitter zero ainda espalha em 10 % do intervalo
	if InitialDelay(time.Minute, 0, 0.5) != 3*time.Second {
		t.Fatal("espalhamento mínimo de 10 %")
	}
}

func TestAddValidates(t *testing.T) {
	s := New(quietLogger(), 0.1)
	noop := func(context.Context) error { return nil }
	if err := s.Add(Task{Name: "", Interval: time.Second, Run: noop}); err == nil {
		t.Fatal("nome vazio")
	}
	if err := s.Add(Task{Name: "a", Interval: 0, Run: noop}); err == nil {
		t.Fatal("intervalo zero")
	}
	if err := s.Add(Task{Name: "a", Interval: time.Second, Run: noop}); err != nil {
		t.Fatal(err)
	}
	if err := s.Add(Task{Name: "a", Interval: time.Second, Run: noop}); err == nil {
		t.Fatal("nome repetido")
	}
	s.Start(context.Background())
	defer func() { _ = s.Stop(context.Background()) }()
	if err := s.Add(Task{Name: "b", Interval: time.Second, Run: noop}); err == nil {
		t.Fatal("Add depois de Start")
	}
}

func TestRunsRepeatedlyWithoutOverlap(t *testing.T) {
	s := New(quietLogger(), 0.2)
	var runs, running, overlap atomic.Int32
	_ = s.Add(Task{Name: "lenta", Interval: 5 * time.Millisecond, Run: func(ctx context.Context) error {
		if running.Add(1) > 1 {
			overlap.Add(1)
		}
		time.Sleep(8 * time.Millisecond) // mais lenta que o intervalo
		running.Add(-1)
		runs.Add(1)
		return errors.New("falha registrada no log, não derruba o scheduler")
	}})
	s.Start(context.Background())
	deadline := time.Now().Add(2 * time.Second)
	for runs.Load() < 4 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if err := s.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runs.Load() < 4 {
		t.Fatalf("esperava ao menos 4 execuções, houve %d", runs.Load())
	}
	if overlap.Load() != 0 {
		t.Fatal("execuções da mesma tarefa se sobrepuseram")
	}
}

func TestPanicDoesNotKillScheduler(t *testing.T) {
	s := New(quietLogger(), 0)
	var runs atomic.Int32
	_ = s.Add(Task{Name: "panico", Interval: 2 * time.Millisecond, Run: func(context.Context) error {
		runs.Add(1)
		panic("boom")
	}})
	s.Start(context.Background())
	deadline := time.Now().Add(2 * time.Second)
	for runs.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	_ = s.Stop(context.Background())
	if runs.Load() < 3 {
		t.Fatalf("pânico interrompeu a tarefa: %d execuções", runs.Load())
	}
}

func TestStopWaitsForRunningTask(t *testing.T) {
	s := New(quietLogger(), 0)
	started := make(chan struct{})
	var finished atomic.Bool
	_ = s.Add(Task{Name: "envio", Interval: time.Millisecond, Timeout: time.Second, Run: func(ctx context.Context) error {
		select {
		case started <- struct{}{}:
		default:
		}
		time.Sleep(30 * time.Millisecond)
		finished.Store(true)
		return nil
	}})
	s.Start(context.Background())
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := s.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if !finished.Load() {
		t.Fatal("Stop voltou antes de a execução em andamento terminar")
	}
}

func TestStopCancelsRunningTaskAfterDeadline(t *testing.T) {
	s := New(quietLogger(), 0)
	started := make(chan struct{}, 1)
	var sawCancel atomic.Bool
	_ = s.Add(Task{Name: "travada", Interval: time.Millisecond, Timeout: time.Minute, Run: func(ctx context.Context) error {
		started <- struct{}{}
		<-ctx.Done()
		sawCancel.Store(true)
		return ctx.Err()
	}})
	s.Start(context.Background())
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := s.Stop(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("esperava prazo vencido, veio %v", err)
	}
	if !sawCancel.Load() {
		t.Fatal("a tarefa travada não recebeu cancelamento")
	}
}

func TestParentContextStopsScheduling(t *testing.T) {
	s := New(quietLogger(), 0)
	var runs atomic.Int32
	_ = s.Add(Task{Name: "t", Interval: time.Millisecond, Run: func(context.Context) error { runs.Add(1); return nil }})
	ctx, cancel := context.WithCancel(context.Background())
	s.Start(ctx)
	time.Sleep(10 * time.Millisecond)
	cancel()
	_ = s.Stop(context.Background())
	n := runs.Load()
	time.Sleep(10 * time.Millisecond)
	if runs.Load() != n {
		t.Fatal("tarefa continuou rodando depois do cancelamento")
	}
}

func TestIntervalFnOverridesInterval(t *testing.T) {
	task := Task{Name: "hb", Interval: time.Hour, Run: func(context.Context) error { return nil }}
	if task.next() != time.Hour {
		t.Fatal("sem IntervalFn vale Interval")
	}
	task.IntervalFn = func() time.Duration { return 0 }
	if task.next() != time.Hour {
		t.Fatal("IntervalFn zero mantém Interval")
	}
	task.IntervalFn = func() time.Duration { return 30 * time.Second }
	if task.next() != 30*time.Second {
		t.Fatal("IntervalFn deve substituir Interval")
	}
}
