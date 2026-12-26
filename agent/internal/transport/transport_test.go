package transport

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
)

var bg = context.Background()

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock { return &clock{t: time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)} }

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func gz(s string) []byte {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(s))
	_ = w.Close()
	return b.Bytes()
}

// --- backoff ---

func TestBackoffGrowsAndIsCapped(t *testing.T) {
	b := Backoff{Base: time.Second, Max: time.Minute}
	cases := []struct {
		attempt  int
		min, max time.Duration
	}{
		{0, 500 * time.Millisecond, time.Second},
		{1, time.Second, 2 * time.Second},
		{3, 4 * time.Second, 8 * time.Second},
		{10, 30 * time.Second, time.Minute},
		{1000, 30 * time.Second, time.Minute},
	}
	for _, c := range cases {
		for _, r := range []float64{0, 0.5, 0.999} {
			d := b.Next(c.attempt, 0, r)
			if d < c.min || d > c.max {
				t.Fatalf("tentativa %d, r=%v: %s fora de [%s, %s]", c.attempt, r, d, c.min, c.max)
			}
		}
	}
	if d := b.Next(0, 90*time.Second, 0); d != 90*time.Second {
		t.Fatalf("Retry-After deve ser respeitado: %s", d)
	}
	if d := b.Next(0, 5*time.Hour, 0); d != time.Hour {
		t.Fatalf("Retry-After limitado a 1 h: %s", d)
	}
}

// --- circuit breaker ---

func TestBreakerOpensHalfOpensAndCloses(t *testing.T) {
	clk := newClock()
	b := NewBreaker(3, 10*time.Second, clk.Now)
	for range 2 {
		if b.Allow() != nil {
			t.Fatal("fechado deve permitir")
		}
		b.Failure()
	}
	if b.State() != Closed {
		t.Fatal("2 falhas ainda não abrem")
	}
	b.Release() // rodada sem envio não zera a contagem
	_ = b.Allow()
	b.Failure()
	if b.State() != Open || !errors.Is(b.Allow(), ErrCircuitOpen) {
		t.Fatal("3 falhas seguidas devem abrir o circuito")
	}
	clk.Advance(10 * time.Second)
	if b.Allow() != nil {
		t.Fatal("após o resfriamento, uma tentativa de teste")
	}
	if !errors.Is(b.Allow(), ErrCircuitOpen) {
		t.Fatal("só uma tentativa de teste por vez")
	}
	b.Failure() // teste falhou: reabre com resfriamento dobrado
	clk.Advance(10 * time.Second)
	if !errors.Is(b.Allow(), ErrCircuitOpen) {
		t.Fatal("resfriamento deveria ter dobrado para 20 s")
	}
	clk.Advance(10 * time.Second)
	if b.Allow() != nil {
		t.Fatal("após 20 s, nova tentativa de teste")
	}
	b.Success()
	if b.State() != Closed || b.Allow() != nil {
		t.Fatal("sucesso fecha o circuito")
	}
}

func TestBreakerReleaseFreesProbe(t *testing.T) {
	clk := newClock()
	b := NewBreaker(1, time.Second, clk.Now)
	_ = b.Allow()
	b.Failure()
	clk.Advance(time.Second)
	if b.Allow() != nil {
		t.Fatal("tentativa de teste")
	}
	b.Release()
	if b.Allow() != nil {
		t.Fatal("Release deve liberar a próxima tentativa de teste")
	}
}

func TestBreakerTrip(t *testing.T) {
	clk := newClock()
	b := NewBreaker(5, time.Second, clk.Now)
	b.Trip()
	clk.Advance(19 * time.Second)
	if !errors.Is(b.Allow(), ErrCircuitOpen) {
		t.Fatal("Trip usa o resfriamento máximo (20× o base)")
	}
	clk.Advance(time.Second)
	if b.Allow() != nil {
		t.Fatal("após o resfriamento máximo, tentativa de teste")
	}
}

// --- client ---

func TestClassify(t *testing.T) {
	now := time.Now()
	cases := map[int]Class{
		200: Delivered, 202: Delivered, 409: Delivered,
		400: Rejected, 413: Rejected, 422: Rejected,
		401: Unauthorized, 403: Unauthorized,
		301: Retry, 404: Retry, 405: Retry, 408: Retry, 429: Retry, 500: Retry, 502: Retry, 503: Retry,
	}
	for status, want := range cases {
		if got := classify(status, "", now).Class; got != want {
			t.Errorf("HTTP %d: %s, esperado %s", status, got, want)
		}
	}
	if r := classify(429, "7", now); r.RetryAfter != 7*time.Second {
		t.Fatalf("Retry-After em segundos: %s", r.RetryAfter)
	}
	date := now.Add(2 * time.Minute).UTC().Format(http.TimeFormat)
	if r := classify(503, date, now); r.RetryAfter < time.Minute || r.RetryAfter > 2*time.Minute {
		t.Fatalf("Retry-After em data HTTP: %s", r.RetryAfter)
	}
	if r := classify(503, "lixo", now); r.RetryAfter != 0 {
		t.Fatal("Retry-After inválido vira zero")
	}
}

func TestClientSendsHeadersSignsAndDoesNotFollowRedirects(t *testing.T) {
	var got *http.Request
	var gotBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/base/redir" {
			http.Redirect(w, r, "https://outro-destino.exemplo/", http.StatusFound)
			return
		}
		got = r.Clone(bg)
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	signer := SignerFunc(func(req *http.Request, body []byte) error {
		req.Header.Set("X-Test-Signature", "assinado:"+strconv.Itoa(len(body)))
		return nil
	})
	c, err := NewClient(ClientOptions{BaseURL: srv.URL + "/base", RequestTimeout: 5 * time.Second, Signer: signer, Version: "0.1.0"})
	if err != nil {
		t.Fatal(err)
	}
	body := gz(`{"ok":true}`)
	it := buffer.Item{ID: "lote-1", Kind: "telemetry", ContentType: "application/json", ContentEncoding: "gzip", Body: body}
	res := c.Send(bg, it, "/agent/v1/telemetry")
	if res.Class != Delivered || res.Status != 202 {
		t.Fatalf("%+v", res)
	}
	if got.URL.Path != "/base/agent/v1/telemetry" || got.Method != http.MethodPost {
		t.Fatalf("destino errado: %s %s", got.Method, got.URL.Path)
	}
	h := got.Header
	if h.Get("Idempotency-Key") != "lote-1" || h.Get("Content-Encoding") != "gzip" ||
		h.Get("Content-Type") != "application/json" || !strings.HasPrefix(h.Get("User-Agent"), "advisor-agent/0.1.0 (") ||
		!strings.HasPrefix(h.Get("X-Test-Signature"), "assinado:") {
		t.Fatalf("cabeçalhos: %v", h)
	}
	if !bytes.Equal(gotBody, body) {
		t.Fatal("corpo alterado no envio")
	}

	res = c.Send(bg, it, "/redir")
	if res.Class != Retry || res.Status != http.StatusFound {
		t.Fatalf("redirecionamento não pode ser seguido: %+v", res)
	}
}

func TestClientNetworkErrorIsRetry(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close() // ninguém escutando
	c, _ := NewClient(ClientOptions{BaseURL: url, RequestTimeout: time.Second})
	res := c.Send(bg, buffer.Item{ID: "x", ContentType: "application/json", Body: []byte("{}")}, "/x")
	if res.Class != Retry || !res.IsNetwork() {
		t.Fatalf("%+v", res)
	}
}

func TestSignerErrorIsRetryAndNothingIsSent(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { calls.Add(1) }))
	defer srv.Close()
	c, _ := NewClient(ClientOptions{BaseURL: srv.URL, RequestTimeout: time.Second,
		Signer: SignerFunc(func(*http.Request, []byte) error { return errors.New("sem credencial") })})
	res := c.Send(bg, buffer.Item{ID: "x", ContentType: "application/json", Body: []byte("{}")}, "/x")
	if res.Class != Retry || calls.Load() != 0 {
		t.Fatalf("%+v, chamadas=%d", res, calls.Load())
	}
}

// --- forwarder (buffer real + servidor HTTP de teste) ---

type platform struct {
	mu       sync.Mutex
	statuses []int // respostas em ordem; a última se repete
	received []string
}

func (p *platform) handler(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	status := p.statuses[0]
	if len(p.statuses) > 1 {
		p.statuses = p.statuses[1:]
	}
	if status < 300 || status == http.StatusConflict {
		p.received = append(p.received, r.Header.Get("Idempotency-Key"))
	}
	w.WriteHeader(status)
}

func (p *platform) set(statuses ...int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.statuses = statuses
}

func (p *platform) got() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.received...)
}

func setup(t *testing.T, p *platform) (*Forwarder, *buffer.Store, *clock) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(p.handler))
	t.Cleanup(srv.Close)
	clk := newClock()
	store, err := buffer.Open(t.TempDir(), buffer.Options{MaxBytes: 1 << 20, MaxAge: 24 * time.Hour, Now: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	c, err := NewClient(ClientOptions{BaseURL: srv.URL, RequestTimeout: 2 * time.Second, Version: "test"})
	if err != nil {
		t.Fatal(err)
	}
	f := &Forwarder{
		Queue:     store,
		Sender:    c,
		Router:    Routes{"telemetry": "/agent/v1/telemetry"},
		Breaker:   NewBreaker(3, 30*time.Second, clk.Now),
		Backoff:   Backoff{Base: time.Second, Max: time.Minute},
		Log:       quiet(),
		BatchSize: 10,
		Now:       clk.Now,
		Rand:      func() float64 { return 0.5 },
	}
	return f, store, clk
}

func enqueue(t *testing.T, s *buffer.Store, ids ...string) {
	t.Helper()
	for _, id := range ids {
		if _, err := s.Enqueue(bg, buffer.Item{ID: id, Kind: "telemetry", ContentType: "application/json", ContentEncoding: "gzip", Body: gz(id)}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestForwarderDeliversInOrderAndAcks(t *testing.T) {
	p := &platform{statuses: []int{202, 409, 202}}
	f, store, _ := setup(t, p)
	enqueue(t, store, "a", "b", "c")
	st, err := f.Flush(bg)
	if err != nil || st.Delivered != 3 {
		t.Fatalf("%+v %v", st, err)
	}
	if got := p.got(); strings.Join(got, ",") != "a,b,c" {
		t.Fatalf("ordem: %v", got)
	}
	s, _ := store.Stats(bg)
	if s.Items != 0 {
		t.Fatal("lotes entregues devem sair do buffer")
	}
}

func TestForwarderKeepsDataDuringOutageAndRecovers(t *testing.T) {
	p := &platform{statuses: []int{503}}
	f, store, clk := setup(t, p)
	enqueue(t, store, "a", "b")

	// 3 rodadas com falha abrem o circuito; nada é perdido.
	for i := range 3 {
		st, err := f.Flush(bg)
		if err != nil || st.Deferred != 1 {
			t.Fatalf("rodada %d: %+v %v", i, st, err)
		}
		clk.Advance(2 * time.Minute) // passa o backoff do lote
	}
	if f.Breaker.State() != Open {
		t.Fatalf("circuito deveria estar aberto: %s", f.Breaker.State())
	}
	// O resfriamento de 30 s já passou no último Advance; abre o circuito de novo no instante
	// atual para conferir que, aberto, ele não deixa nada sair.
	f.Breaker = NewBreaker(3, 30*time.Second, clk.Now)
	for range 3 {
		_ = f.Breaker.Allow()
		f.Breaker.Failure()
	}
	before := len(p.got())
	if st, _ := f.Flush(bg); st != (FlushStats{}) {
		t.Fatalf("com circuito aberto não deve enviar: %+v", st)
	}
	if len(p.got()) != before {
		t.Fatal("enviou com o circuito aberto")
	}
	s, _ := store.Stats(bg)
	if s.Items != 2 {
		t.Fatalf("dados perdidos durante a queda: %+v", s)
	}

	// Plataforma volta; passa o resfriamento: tentativa de teste fecha o circuito e drena tudo.
	p.set(202)
	clk.Advance(30 * time.Second)
	st, err := f.Flush(bg)
	if err != nil || st.Delivered != 2 || f.Breaker.State() != Closed {
		t.Fatalf("%+v %v %s", st, err, f.Breaker.State())
	}
}

func TestForwarderBackoffPostponesItem(t *testing.T) {
	p := &platform{statuses: []int{500, 202}}
	f, store, clk := setup(t, p)
	enqueue(t, store, "a")
	if st, _ := f.Flush(bg); st.Deferred != 1 {
		t.Fatalf("%+v", st)
	}
	// backoff da 1ª falha com r=0,5: entre 0,5 s e 1 s → 750 ms
	if st, _ := f.Flush(bg); st != (FlushStats{}) {
		t.Fatalf("lote adiado não deveria sair antes do backoff: %+v", st)
	}
	clk.Advance(time.Second)
	if st, _ := f.Flush(bg); st.Delivered != 1 {
		t.Fatalf("%+v", st)
	}
}

func TestForwarderRejectedIsDroppedAndCounted(t *testing.T) {
	p := &platform{statuses: []int{422, 202}}
	f, store, _ := setup(t, p)
	enqueue(t, store, "ruim", "bom")
	st, err := f.Flush(bg)
	if err != nil || st.Rejected != 1 || st.Delivered != 1 {
		t.Fatalf("%+v %v", st, err)
	}
	s, _ := store.Stats(bg)
	if s.Items != 0 || s.Dropped[buffer.DropRejected] != 1 {
		t.Fatalf("%+v", s)
	}
}

func TestForwarderUnauthorizedPausesAndKeepsData(t *testing.T) {
	p := &platform{statuses: []int{401}}
	f, store, _ := setup(t, p)
	enqueue(t, store, "a", "b")
	st, _ := f.Flush(bg)
	if st.Deferred != 1 || f.Breaker.State() != Open {
		t.Fatalf("%+v %s", st, f.Breaker.State())
	}
	s, _ := store.Stats(bg)
	if s.Items != 2 {
		t.Fatal("credencial recusada não pode apagar dados")
	}
}

func TestForwarderUnknownKindStaysBuffered(t *testing.T) {
	p := &platform{statuses: []int{202}}
	f, store, _ := setup(t, p)
	if _, err := store.Enqueue(bg, buffer.Item{ID: "z", Kind: "novo-tipo", ContentType: "application/json", Body: []byte("{}")}); err != nil {
		t.Fatal(err)
	}
	st, _ := f.Flush(bg)
	if st.Deferred != 1 || len(p.got()) != 0 {
		t.Fatalf("%+v", st)
	}
	s, _ := store.Stats(bg)
	if s.Items != 1 {
		t.Fatal("lote sem rota deve continuar no buffer")
	}
}

func TestClassifyReadsProblemCode(t *testing.T) {
	now := time.Now()
	h := http.Header{}
	r := Classify(&Response{Status: 401, Header: h, Body: []byte(`{"status":401,"code":"AGENT_REVOKED"}`)}, now)
	if r.Class != Unauthorized || !r.Revoked() || !strings.Contains(r.Err.Error(), "AGENT_REVOKED") {
		t.Fatalf("%+v", r)
	}
	if UnauthorizedMessage(r) == UnauthorizedMessage(Result{}) {
		t.Fatal("revogação deve ter mensagem própria")
	}
	r = Classify(&Response{Status: 202, Header: h, Body: []byte(`{"batchId":"x"}`)}, now)
	if r.Class != Delivered || r.Code != "" || r.Err != nil || string(r.Body) != `{"batchId":"x"}` {
		t.Fatalf("%+v", r)
	}
	r = Classify(&Response{Status: 503, Header: h, Body: []byte("<html>")}, now)
	if r.Class != Retry || r.Code != "" {
		t.Fatalf("%+v", r)
	}
}

// Assinatura só para consulta não é credencial errada: o log não pode mandar reinstalar o agente.
func TestReadOnlySubscriptionIsNotACredentialProblem(t *testing.T) {
	r := Classify(&Response{Status: 403, Header: http.Header{}, Body: []byte(`{"status":403,"code":"ENTITLEMENT_READ_ONLY"}`)}, time.Now())
	if r.Class != Unauthorized || r.Code != ReadOnlyCode {
		t.Fatalf("precisa pausar os envios e guardar os dados: %+v", r)
	}
	if msg := UnauthorizedMessage(r); !strings.Contains(msg, "assinatura") || strings.Contains(msg, "recusou a credencial") {
		t.Errorf("mensagem do log: %q", msg)
	}
	if err := r.Err.Error(); !strings.Contains(err, "assinatura") || strings.Contains(err, "credencial") {
		t.Errorf("erro: %q", err)
	}
	if msg := UnauthorizedMessage(Result{Code: FeatureLockedCode}); strings.Contains(msg, "recusou a credencial") {
		t.Errorf("recurso desligado: %q", msg)
	}
}

type codeSender map[string]Result // por tipo de lote

func (c codeSender) Send(_ context.Context, it buffer.Item, _ string) Result { return c[it.Kind] }

// Recurso opcional desligado na plataforma (403) descarta só aquele lote; os dos bancos seguem.
func TestLockedOptionalFeatureDoesNotSuspendDelivery(t *testing.T) {
	locked := Result{Class: Unauthorized, Status: http.StatusForbidden, Code: FeatureLockedCode}
	run := func(host Result) (FlushStats, State) {
		s, err := buffer.Open(t.TempDir(), buffer.Options{MaxBytes: 1 << 20, MaxAge: 24 * time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = s.Close() }()
		for _, k := range []string{"telemetry.host", "telemetry"} {
			if _, err := s.Enqueue(context.Background(), buffer.Item{ID: k, Kind: k, ContentType: "application/json", Body: []byte("{}")}); err != nil {
				t.Fatal(err)
			}
		}
		br := NewBreaker(3, time.Minute, nil)
		f := &Forwarder{
			Queue: s, Sender: codeSender{"telemetry.host": host, "telemetry": {Class: Delivered, Status: 202}},
			Router: Routes{"telemetry": "/t", "telemetry.host": "/t"}, Breaker: br,
			Backoff: Backoff{Base: time.Second, Max: time.Minute}, Log: slog.New(slog.DiscardHandler),
			Optional: map[string]bool{"telemetry.host": true},
		}
		st, err := f.Flush(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return st, br.State()
	}
	if st, _ := run(locked); st.Rejected != 1 || st.Delivered != 1 {
		t.Errorf("recurso desligado: %+v, esperado 1 descartado e 1 entregue", st)
	}
	revoked := locked
	revoked.Code = "AGENT_REVOKED"
	if st, state := run(revoked); st.Delivered != 0 || st.Rejected != 0 || state != Open {
		t.Errorf("agente revogado: %+v, circuito %s; precisa suspender e guardar tudo", st, state)
	}
}

func TestForwarderDropsUnauthorizedBatches(t *testing.T) {
	p := &platform{statuses: []int{202, 202}}
	f, store, _ := setup(t, p)
	enqueue(t, store, "a", "b", "c")
	f.Allow = func(it buffer.Item) bool { return it.ID != "b" }
	st, err := f.Flush(bg)
	if err != nil || st.Delivered != 2 || st.Rejected != 1 {
		t.Fatalf("%+v %v", st, err)
	}
	if got := p.got(); strings.Join(got, ",") != "a,c" {
		t.Fatalf("o lote não autorizado não pode sair: %v", got)
	}
	if s, _ := store.Stats(bg); s.Items != 0 {
		t.Fatal("o lote não autorizado deve sair do buffer")
	}
}
