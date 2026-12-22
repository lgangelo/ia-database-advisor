package transport

// Testes de resiliência (E09-17): plataforma fora, rede instável e restart do agente, com o
// buffer SQLite real, o cliente HTTP real e um Agent Gateway de mentira que deduplica pelo
// Idempotency-Key, como a ingestão da plataforma faz (packages/telemetry, recibo por batchId).

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
)

// gateway imita a ingestão: grava cada lote uma vez e responde 202 com duplicate:true no reenvio.
// Com down, a conexão cai antes de qualquer resposta (rede ou plataforma fora). Com lose > 0, as
// próximas entregas são gravadas, mas a conexão cai antes da resposta (resposta perdida).
type gateway struct {
	mu               sync.Mutex
	down             bool
	lose             int
	hits             int             // requests que chegaram, inclusive com a plataforma fora
	posts            map[string]int  // requests recebidos por lote
	seen             map[string]bool // lote já gravado
	replied          map[string]bool // a resposta 202 do lote chegou a ser escrita
	order            []string        // ordem em que os lotes foram gravados
	dups             int             // reenvios deduplicados
	resentAfterReply int             // reenvios de lote cuja resposta foi entregue (só depois de o agente morrer antes do ack)
}

func newGateway() *gateway {
	return &gateway{posts: map[string]int{}, seen: map[string]bool{}, replied: map[string]bool{}}
}

func (g *gateway) handler(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.hits++
	if g.down {
		hangUp(w)
		return
	}
	id := r.Header.Get("Idempotency-Key")
	g.posts[id]++
	if g.replied[id] {
		g.resentAfterReply++
	}
	dup := g.seen[id]
	if dup {
		g.dups++
	} else {
		g.seen[id] = true
		g.order = append(g.order, id)
	}
	if g.lose > 0 {
		g.lose--
		hangUp(w)
		return
	}
	g.replied[id] = true
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	fmt.Fprintf(w, `{"batchId":%q,"duplicate":%t}`, id, dup)
}

// hangUp derruba a conexão sem resposta HTTP.
func hangUp(w http.ResponseWriter) {
	if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
		_ = conn.Close()
	}
}

func (g *gateway) setDown(v bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.down = v
}

func (g *gateway) loseReplies(n int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lose = n
}

func (g *gateway) hitCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.hits
}

func (g *gateway) postsOf(ids ...string) []int {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]int, len(ids))
	for i, id := range ids {
		out[i] = g.posts[id]
	}
	return out
}

func (g *gateway) dupCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.dups
}

// assertDelivered: a plataforma gravou exatamente want, nessa ordem, e o agente reenviou
// exatamente resent lote(s) cuja resposta de aceite chegou. Fora do restart no meio da
// confirmação, isso é zero: um lote com 202 recebido sai do buffer e não volta.
func (g *gateway) assertDelivered(t *testing.T, want []string, resent int) {
	t.Helper()
	g.mu.Lock()
	defer g.mu.Unlock()
	if !slices.Equal(g.order, want) {
		t.Fatalf("lotes gravados na plataforma: %v, esperado %v (ordem, sem perda)", g.order, want)
	}
	if g.resentAfterReply != resent {
		t.Fatalf("o agente reenviou %d lote(s) já aceitos, esperado %d", g.resentAfterReply, resent)
	}
}

func startGateway(t *testing.T, g *gateway) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(g.handler))
	t.Cleanup(srv.Close)
	return srv.URL
}

func openStore(t *testing.T, dir string, maxBytes int64, clk *clock) *buffer.Store {
	t.Helper()
	s, err := buffer.Open(dir, buffer.Options{MaxBytes: maxBytes, MaxAge: 24 * time.Hour, Now: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func newFwd(t *testing.T, url string, q Queue, clk *clock) *Forwarder {
	t.Helper()
	c, err := NewClient(ClientOptions{BaseURL: url, RequestTimeout: 2 * time.Second, Version: "test"})
	if err != nil {
		t.Fatal(err)
	}
	return &Forwarder{
		Queue:     q,
		Sender:    c,
		Router:    Routes{"telemetry": "/agent/v1/telemetry"},
		Breaker:   NewBreaker(3, 30*time.Second, clk.Now),
		Backoff:   Backoff{Base: time.Second, Max: time.Minute},
		Log:       quiet(),
		BatchSize: 10,
		Now:       clk.Now,
		Rand:      func() float64 { return 0.5 },
	}
}

func put(t *testing.T, s *buffer.Store, id string, size int) {
	t.Helper()
	it := buffer.Item{ID: id, Kind: "telemetry", ContentType: "application/json", Body: bytes.Repeat([]byte("x"), size)}
	if _, err := s.Enqueue(bg, it); err != nil {
		t.Fatal(err)
	}
}

func stats(t *testing.T, s *buffer.Store) buffer.Stats {
	t.Helper()
	st, err := s.Stats(bg)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

// drain roda rodadas de envio, avançando o relógio além de qualquer backoff (1 min) ou
// resfriamento do circuito (até 20 × 30 s), até o buffer esvaziar.
func drain(t *testing.T, f *Forwarder, s *buffer.Store, clk *clock) {
	t.Helper()
	for range 50 {
		if _, err := f.Flush(bg); err != nil {
			t.Fatal(err)
		}
		if stats(t, s).Items == 0 {
			return
		}
		clk.Advance(11 * time.Minute)
	}
	t.Fatalf("buffer não esvaziou com a plataforma de volta: %+v", stats(t, s))
}

func TestOutageBufferStaysWithinLimitAndDrainsOnce(t *testing.T) {
	g := newGateway()
	url := startGateway(t, g)
	clk := newClock()
	const limit, size = 4096, 512 // cabem 8 lotes
	store := openStore(t, t.TempDir(), limit, clk)
	f := newFwd(t, url, store, clk)

	// Plataforma fora por 5 min, com um lote novo a cada 15 s (20 lotes).
	g.setDown(true)
	sawOpen := false
	for i := range 20 {
		put(t, store, fmt.Sprintf("b%02d", i), size)
		if _, err := f.Flush(bg); err != nil {
			t.Fatal(err)
		}
		if st := stats(t, store); st.Bytes > limit {
			t.Fatalf("buffer passou do limite: %d bytes", st.Bytes)
		}
		sawOpen = sawOpen || f.Breaker.State() == Open
		clk.Advance(15 * time.Second)
	}
	if !sawOpen || f.Breaker.State() == Closed {
		t.Fatalf("o circuito deveria abrir com a plataforma fora (agora: %s)", f.Breaker.State())
	}
	// Sem o circuito seriam 20 tentativas; aberto, ele só deixa passar as de teste.
	if n := g.hitCount(); n < 3 || n >= 10 {
		t.Fatalf("tentativas com a plataforma fora: %d (esperado de 3 a 9)", n)
	}
	st := stats(t, store)
	if st.Items != 8 || st.Dropped[buffer.DropCapacity] != 12 || st.DroppedTotal() != 12 {
		t.Fatalf("durante a queda: %+v (esperados 8 lotes e 12 descartes, os mais antigos)", st)
	}

	// A plataforma volta: a tentativa de teste fecha o circuito e o buffer drena, sem duplicar.
	g.setDown(false)
	drain(t, f, store, clk)
	if f.Breaker.State() != Closed {
		t.Fatalf("circuito não fechou com a plataforma de volta: %s", f.Breaker.State())
	}
	var want []string
	for i := 12; i < 20; i++ {
		want = append(want, fmt.Sprintf("b%02d", i))
	}
	g.assertDelivered(t, want, 0)
	for i, n := range g.postsOf(want...) {
		if n != 1 {
			t.Fatalf("lote %s enviado %d vezes com a plataforma no ar", want[i], n)
		}
	}
}

func TestUnstableNetworkLostRepliesAreDeduplicated(t *testing.T) {
	g := newGateway()
	url := startGateway(t, g)
	clk := newClock()
	store := openStore(t, t.TempDir(), 1<<20, clk)
	f := newFwd(t, url, store, clk)
	ids := []string{"l1", "l2", "l3", "l4", "l5", "l6"}
	for _, id := range ids {
		put(t, store, id, 256)
	}

	// Rede instável: a conexão cai em uma de cada três rodadas, e as duas primeiras entregas são
	// gravadas na plataforma, mas a resposta se perde no caminho (o agente precisa reenviar).
	g.loseReplies(2)
	for round := range 12 {
		g.setDown(round%3 == 1)
		if _, err := f.Flush(bg); err != nil {
			t.Fatal(err)
		}
		if st := stats(t, store); st.DroppedTotal() != 0 {
			t.Fatalf("rodada %d: lote descartado por falha de rede: %+v", round, st)
		}
		clk.Advance(11 * time.Minute)
	}
	g.setDown(false)
	drain(t, f, store, clk)

	g.assertDelivered(t, ids, 0)
	if n := g.dupCount(); n < 2 {
		t.Fatalf("reenvios deduplicados: %d (as 2 respostas perdidas exigem reenvio)", n)
	}
	if f.Breaker.State() != Closed {
		t.Fatalf("circuito: %s", f.Breaker.State())
	}
}

// dyingQueue simula o agente morto entre o aceite da plataforma e a confirmação no buffer.
type dyingQueue struct{ *buffer.Store }

func (dyingQueue) Ack(context.Context, string) error {
	return errors.New("agente parou antes de confirmar o lote")
}

func TestRestartKeepsPendingAndDoesNotResendAccepted(t *testing.T) {
	g := newGateway()
	url := startGateway(t, g)
	clk := newClock()
	dir := t.TempDir()
	ids := []string{"r1", "r2", "r3", "r4"}
	store := openStore(t, dir, 1<<20, clk)
	for _, id := range ids {
		put(t, store, id, 256)
	}

	// 1ª execução: r1 e r2 entregues e confirmados; r3 chega à plataforma, mas o agente para
	// antes de tirá-lo do buffer.
	f := newFwd(t, url, store, clk)
	f.BatchSize = 2
	if st, err := f.Flush(bg); err != nil || st.Delivered != 2 {
		t.Fatalf("1ª rodada: %+v %v", st, err)
	}
	f.Queue = dyingQueue{store}
	if _, err := f.Flush(bg); err == nil || !strings.Contains(err.Error(), "antes de confirmar") {
		t.Fatalf("a falha ao confirmar deveria interromper a rodada: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	// 2ª execução, sobre o mesmo arquivo: só r3 e r4 continuam pendentes.
	store = openStore(t, dir, 1<<20, clk)
	if st := stats(t, store); st.Items != 2 {
		t.Fatalf("após o restart: %+v (esperados r3 e r4)", st)
	}
	f = newFwd(t, url, store, clk)
	drain(t, f, store, clk)

	g.assertDelivered(t, ids, 1) // r3: aceito, mas o agente parou antes do ack
	// r1 e r2 não voltam; r3 volta uma vez e a plataforma deduplica pelo batchId.
	if got := g.postsOf(ids...); !slices.Equal(got, []int{1, 1, 2, 1}) {
		t.Fatalf("envios por lote: %v, esperado [1 1 2 1]", got)
	}
	if g.dupCount() != 1 {
		t.Fatalf("reenvios deduplicados: %d, esperado 1 (r3)", g.dupCount())
	}
}
