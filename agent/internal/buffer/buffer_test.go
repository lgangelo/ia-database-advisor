package buffer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
)

// fakeClock é um relógio manual, seguro para uso concorrente.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *fakeClock { return &fakeClock{t: time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)} }

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func open(t *testing.T, dir string, maxBytes int64, maxAge time.Duration, clk *fakeClock) *Store {
	t.Helper()
	s, err := Open(dir, Options{MaxBytes: maxBytes, MaxAge: maxAge, Now: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func item(id string, size int) Item {
	return Item{ID: id, Kind: "telemetry", ContentType: "application/json", ContentEncoding: "gzip", Body: bytes.Repeat([]byte{'x'}, size)}
}

var ctx = context.Background()

func TestPragmasAndPermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "dados")
	s := open(t, dir, 1<<20, 24*time.Hour, newClock())
	defer s.Close()

	var mode string
	if err := s.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Fatalf("journal_mode = %q (%v), esperado wal", mode, err)
	}
	var syncMode int
	if err := s.db.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&syncMode); err != nil || syncMode != 2 {
		t.Fatalf("synchronous = %d (%v), esperado 2 (FULL)", syncMode, err)
	}
	if runtime.GOOS != "windows" {
		for p, want := range map[string]os.FileMode{dir: 0o700, s.Path(): 0o600} {
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if fi.Mode().Perm() != want {
				t.Fatalf("%s: permissão %o, esperado %o", p, fi.Mode().Perm(), want)
			}
		}
	}
}

func TestEnqueueReadyAckRetryReject(t *testing.T) {
	clk := newClock()
	s := open(t, t.TempDir(), 1<<20, 24*time.Hour, clk)
	defer s.Close()

	for i := range 3 {
		if _, err := s.Enqueue(ctx, item(fmt.Sprintf("b%d", i), 10)); err != nil {
			t.Fatal(err)
		}
	}
	// idempotente pelo id
	if _, err := s.Enqueue(ctx, item("b0", 10)); err != nil {
		t.Fatal(err)
	}
	got, err := s.Ready(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0].ID != "b0" || got[2].ID != "b2" {
		t.Fatalf("ordem/quantidade errada: %+v", got)
	}
	if got[0].ContentEncoding != "gzip" || got[0].Kind != "telemetry" || len(got[0].Body) != 10 {
		t.Fatalf("campos não preservados: %+v", got[0])
	}

	if err := s.Ack(ctx, "b0"); err != nil {
		t.Fatal(err)
	}
	if err := s.Retry(ctx, "b1", clk.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.Reject(ctx, "b2"); err != nil {
		t.Fatal(err)
	}
	got, _ = s.Ready(ctx, 10)
	if len(got) != 0 {
		t.Fatalf("b1 adiado não deveria estar pronto: %+v", got)
	}
	clk.Advance(time.Minute)
	got, _ = s.Ready(ctx, 10)
	if len(got) != 1 || got[0].ID != "b1" || got[0].Attempts != 1 {
		t.Fatalf("retry não registrado: %+v", got)
	}
	st, _ := s.Stats(ctx)
	if st.Items != 1 || st.Bytes != 10 || st.Dropped[DropRejected] != 1 {
		t.Fatalf("stats: %+v", st)
	}
}

func TestInvalidAndTooLarge(t *testing.T) {
	s := open(t, t.TempDir(), 100, 24*time.Hour, newClock())
	defer s.Close()
	if _, err := s.Enqueue(ctx, Item{ID: "x"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("esperava ErrInvalid: %v", err)
	}
	if _, err := s.Enqueue(ctx, item("grande", 101)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("esperava ErrTooLarge: %v", err)
	}
}

func TestCapacityDropsOldestFirst(t *testing.T) {
	s := open(t, t.TempDir(), 1000, 24*time.Hour, newClock())
	defer s.Close()
	for i := range 3 {
		if n, err := s.Enqueue(ctx, item(fmt.Sprintf("b%d", i), 300)); err != nil || n != 0 {
			t.Fatalf("b%d: dropped=%d err=%v", i, n, err)
		}
	}
	// 900 + 300 > 1000 → sai o mais antigo (b0)
	n, err := s.Enqueue(ctx, item("b3", 300))
	if err != nil || n != 1 {
		t.Fatalf("dropped=%d err=%v", n, err)
	}
	// 900 + 700 > 1000 → saem b1 e b2 (precisa liberar 600)
	n, err = s.Enqueue(ctx, item("b4", 700))
	if err != nil || n != 2 {
		t.Fatalf("dropped=%d err=%v", n, err)
	}
	// b3 (300) + b4 (700) = 1000: cabe exatamente
	got, _ := s.Ready(ctx, 10)
	if len(got) != 2 || got[0].ID != "b3" || got[1].ID != "b4" {
		t.Fatalf("restaram %+v", got)
	}
	st, _ := s.Stats(ctx)
	if st.Bytes > 1000 || st.Dropped[DropCapacity] != 3 || st.DroppedTotal() != 3 {
		t.Fatalf("stats: %+v", st)
	}
}

func TestPruneByAge(t *testing.T) {
	clk := newClock()
	s := open(t, t.TempDir(), 1<<20, 24*time.Hour, clk)
	defer s.Close()
	_, _ = s.Enqueue(ctx, item("velho", 10))
	clk.Advance(23 * time.Hour)
	_, _ = s.Enqueue(ctx, item("novo", 10))
	clk.Advance(2 * time.Hour) // velho: 25 h; novo: 2 h
	n, err := s.Prune(ctx)
	if err != nil || n != 1 {
		t.Fatalf("prune: n=%d err=%v", n, err)
	}
	got, _ := s.Ready(ctx, 10)
	if len(got) != 1 || got[0].ID != "novo" {
		t.Fatalf("restaram %+v", got)
	}
	st, _ := s.Stats(ctx)
	if st.Dropped[DropAge] != 1 || !st.OldestAt.Equal(got[0].CreatedAt) {
		t.Fatalf("stats: %+v", st)
	}
}

// TestSurvives24hOfflineAndRestart simula um dia inteiro sem rede, com um lote a cada 15 s
// (a frequência mais alta do PRODUCT §7.5), reinicia o agente no meio e no fim, e confere que
// nada se perdeu e a ordem foi mantida.
func TestSurvives24hOfflineAndRestart(t *testing.T) {
	if testing.Short() {
		t.Skip("simulação de 24 h pulada em -short")
	}
	clk := newClock()
	dir := t.TempDir()
	const perDay = 24 * 60 * 60 / 15 // 5760 lotes
	const size = 512
	s := open(t, dir, 512<<20, 72*time.Hour, clk)
	for i := range perDay {
		if i == perDay/2 { // restart no meio do dia
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			s = open(t, dir, 512<<20, 72*time.Hour, clk)
		}
		if n, err := s.Enqueue(ctx, item(fmt.Sprintf("lote-%05d", i), size)); err != nil || n != 0 {
			t.Fatalf("lote %d: dropped=%d err=%v", i, n, err)
		}
		clk.Advance(15 * time.Second)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s = open(t, dir, 512<<20, 72*time.Hour, clk)
	defer s.Close()
	if n, err := s.Prune(ctx); err != nil || n != 0 {
		t.Fatalf("prune descartou %d (err=%v) com 24 h de idade", n, err)
	}
	st, err := s.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.Items != perDay || st.Bytes != perDay*size || len(st.Dropped) != 0 {
		t.Fatalf("stats após 24 h: %+v", st)
	}
	got, err := s.Ready(ctx, 3)
	if err != nil || len(got) != 3 || got[0].ID != "lote-00000" || got[2].ID != "lote-00002" {
		t.Fatalf("ordem perdida: %+v %v", got, err)
	}
}

// Restart do agente (E09-17): o que foi confirmado não volta, e o lote em espera mantém a
// contagem de tentativas e o horário da próxima (o backoff continua de onde parou).
func TestAckAndRetrySurviveRestart(t *testing.T) {
	clk := newClock()
	dir := t.TempDir()
	s := open(t, dir, 1<<20, 24*time.Hour, clk)
	for _, id := range []string{"a", "b", "c"} {
		if _, err := s.Enqueue(ctx, item(id, 10)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Ack(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := s.Retry(ctx, "b", clk.Now().Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s = open(t, dir, 1<<20, 24*time.Hour, clk)
	defer s.Close()
	got, err := s.Ready(ctx, 10)
	if err != nil || len(got) != 1 || got[0].ID != "c" {
		t.Fatalf("após o restart, só c está pronto (a confirmado, b em espera): %+v %v", got, err)
	}
	clk.Advance(time.Minute)
	got, _ = s.Ready(ctx, 10)
	if len(got) != 2 || got[0].ID != "b" || got[0].Attempts != 2 || got[1].ID != "c" {
		t.Fatalf("b deveria voltar na ordem, com 2 tentativas: %+v", got)
	}
	// O mesmo lote gravado de novo (coletor repetindo o batchId) não duplica.
	if _, err := s.Enqueue(ctx, item("c", 10)); err != nil {
		t.Fatal(err)
	}
	if st, _ := s.Stats(ctx); st.Items != 2 {
		t.Fatalf("stats: %+v", st)
	}
}

func TestRefusesNewerSchema(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir, 1<<20, 24*time.Hour, newClock())
	if _, err := s.db.ExecContext(ctx, "PRAGMA user_version = 99"); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	if _, err := Open(dir, Options{MaxBytes: 1 << 20, MaxAge: time.Hour}); err == nil {
		t.Fatal("deveria recusar schema mais novo")
	}
}

func TestOpenFechaPermissoesJaExistentes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no Windows a permissão é a ACL do instalador")
	}
	dir := filepath.Join(t.TempDir(), "dados")
	s := open(t, dir, 1<<20, 24*time.Hour, newClock())
	path := s.Path()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	// Restaurado de backup, ou criado à mão: permissões abertas demais.
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	s = open(t, dir, 1<<20, 24*time.Hour, newClock())
	defer s.Close()
	for p, want := range map[string]os.FileMode{dir: 0o700, path: 0o600} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != want {
			t.Fatalf("%s: permissão %o, esperado %o", p, fi.Mode().Perm(), want)
		}
	}
}
