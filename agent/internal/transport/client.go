// Package transport envia os lotes do buffer à plataforma por HTTPS (saída, porta 443),
// com retry, backoff exponencial com jitter e circuit breaker.
//
// O transporte não conhece o formato dos lotes nem a autenticação:
//   - Router diz para qual caminho vai cada tipo de lote;
//   - Signer assina o request (HMAC por agente, E09-02/E09-03, definido pela plataforma).
package transport

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"time"

	"advisor/agent/internal/buffer"
)

// Signer assina um request antes do envio. body é o corpo exato que vai no request.
type Signer interface {
	Sign(req *http.Request, body []byte) error
}

// SignerFunc adapta uma função a Signer.
type SignerFunc func(req *http.Request, body []byte) error

// Sign implementa Signer.
func (f SignerFunc) Sign(req *http.Request, body []byte) error { return f(req, body) }

// Unsigned não assina nada. Usado até existir credencial (enrollment, E09-02); a plataforma
// recusará com 401 qualquer request de agente sem assinatura válida.
var Unsigned Signer = SignerFunc(func(*http.Request, []byte) error { return nil })

// Router traduz o tipo do lote no caminho da API.
type Router interface {
	Path(kind string) (string, bool)
}

// Routes é um Router por tabela.
type Routes map[string]string

// Path implementa Router.
func (r Routes) Path(kind string) (string, bool) {
	p, ok := r[kind]
	return p, ok
}

// Class é a classificação do resultado de um envio.
type Class int

const (
	// Delivered: 2xx ou 409 (lote repetido: a plataforma já tem).
	Delivered Class = iota
	// Retry: rede, timeout, 3xx, 404/405, 408, 425, 429, 5xx. Guardar e tentar de novo depois.
	Retry
	// Rejected: 400, 413, 422. Recusa definitiva; não reenviar.
	Rejected
	// Unauthorized: 401, 403. Credencial recusada; parar de enviar e avisar.
	Unauthorized
)

func (c Class) String() string {
	return [...]string{"delivered", "retry", "rejected", "unauthorized"}[c]
}

// Result é o resultado de um envio.
type Result struct {
	Class      Class
	Status     int           // 0 se não houve resposta HTTP
	RetryAfter time.Duration // do cabeçalho Retry-After, se houver
	Err        error         // erro de rede ou descrição da recusa
}

// ClientOptions configura o cliente.
type ClientOptions struct {
	BaseURL        string
	RequestTimeout time.Duration
	Signer         Signer
	Version        string
	// HTTPClient opcional (testes). Sem ele, cria um com TLS 1.2+ e proxy do ambiente.
	HTTPClient *http.Client
}

// Client envia um lote por request.
type Client struct {
	base      *url.URL
	http      *http.Client
	signer    Signer
	userAgent string
}

// maxResponseBytes: o agente lê no máximo isto da resposta (só precisa do status).
const maxResponseBytes = 64 << 10

// NewClient cria o cliente.
func NewClient(o ClientOptions) (*Client, error) {
	u, err := url.Parse(o.BaseURL)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("transport: URL da plataforma inválida")
	}
	if o.Signer == nil {
		o.Signer = Unsigned
	}
	hc := o.HTTPClient
	if hc == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		tr.Proxy = http.ProxyFromEnvironment // HTTPS_PROXY corporativo
		tr.MaxIdleConnsPerHost = 2
		hc = &http.Client{Transport: tr}
	}
	hc.Timeout = o.RequestTimeout
	// Não seguir redirecionamentos: um request assinado nunca vai para outro destino.
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{
		base:      u,
		http:      hc,
		signer:    o.Signer,
		userAgent: fmt.Sprintf("advisor-agent/%s (%s/%s)", o.Version, runtime.GOOS, runtime.GOARCH),
	}, nil
}

// Send envia um lote para o caminho indicado e classifica a resposta.
func (c *Client) Send(ctx context.Context, it buffer.Item, path string) Result {
	target := c.base.JoinPath(path)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), bytes.NewReader(it.Body))
	if err != nil {
		return Result{Class: Rejected, Err: err}
	}
	req.Header.Set("Content-Type", it.ContentType)
	if it.ContentEncoding != "" {
		req.Header.Set("Content-Encoding", it.ContentEncoding)
	}
	req.Header.Set("Idempotency-Key", it.ID)
	req.Header.Set("User-Agent", c.userAgent)
	if err := c.signer.Sign(req, it.Body); err != nil {
		return Result{Class: Retry, Err: fmt.Errorf("assinar request: %w", err)}
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return Result{Class: Retry, Err: err}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponseBytes))
	return classify(resp.StatusCode, resp.Header.Get("Retry-After"), time.Now())
}

func classify(status int, retryAfter string, now time.Time) Result {
	r := Result{Status: status, RetryAfter: parseRetryAfter(retryAfter, now)}
	switch {
	case status >= 200 && status < 300, status == http.StatusConflict:
		r.Class = Delivered
	case status == http.StatusUnauthorized, status == http.StatusForbidden:
		r.Class = Unauthorized
		r.Err = fmt.Errorf("plataforma recusou a credencial do agente (HTTP %d)", status)
	case status == http.StatusBadRequest, status == http.StatusRequestEntityTooLarge,
		status == http.StatusUnprocessableEntity:
		r.Class = Rejected
		r.Err = fmt.Errorf("plataforma recusou o lote (HTTP %d)", status)
	default:
		// 404/405 (plataforma ainda sem a rota), 408, 425, 429, 5xx, 3xx: guardar e tentar depois.
		r.Class = Retry
		r.Err = fmt.Errorf("plataforma respondeu HTTP %d", status)
	}
	return r
}

// parseRetryAfter aceita segundos ou data HTTP. Valores inválidos ou negativos viram zero.
func parseRetryAfter(v string, now time.Time) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if s, err := strconv.Atoi(v); err == nil {
		if s < 0 {
			return 0
		}
		return time.Duration(s) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil && t.After(now) {
		return t.Sub(now)
	}
	return 0
}

// IsNetwork indica se o erro é de rede (sem resposta HTTP).
func (r Result) IsNetwork() bool {
	return r.Status == 0 && r.Err != nil && !errors.Is(r.Err, context.Canceled)
}
