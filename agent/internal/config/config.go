// Package config carrega e valida a configuração local do agente.
//
// Fonte: um arquivo JSON (encoding/json da biblioteca padrão; sem YAML para não trazer
// dependência) e, por cima dele, variáveis de ambiente ADVISOR_AGENT_*. A validação falha
// rápido, com mensagem em pt-BR que diz qual campo corrigir.
//
// A credencial do agente e as senhas de banco NÃO ficam neste arquivo: chegam com o
// enrollment (E09-02) e com `advisor-agent db add` (E09-22), em armazenamento próprio.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Duration aceita "30s", "5m", "24h" no JSON.
type Duration time.Duration

// D devolve o valor como time.Duration.
func (d Duration) D() time.Duration { return time.Duration(d) }

func (d Duration) MarshalJSON() ([]byte, error) { return json.Marshal(time.Duration(d).String()) }

func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("duração deve ser texto como \"30s\" ou \"5m\": %w", err)
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return fmt.Errorf("duração inválida %q: %w", s, err)
	}
	*d = Duration(v)
	return nil
}

// Config é a configuração completa do agente.
type Config struct {
	// PlatformURL é a base da plataforma (ex.: https://advisor-app.exemplo.com.br). HTTPS
	// obrigatório; HTTP só para localhost (testes).
	PlatformURL string `json:"platformUrl"`
	// DataDir guarda o buffer (SQLite) e, no futuro, a identidade do agente. Permissão 0700.
	DataDir  string `json:"dataDir"`
	LogLevel string `json:"logLevel"`
	// ShutdownTimeout limita quanto o agente espera as tarefas em andamento ao parar.
	ShutdownTimeout Duration  `json:"shutdownTimeout"`
	Buffer          Buffer    `json:"buffer"`
	Transport       Transport `json:"transport"`
	Scheduler       Scheduler `json:"scheduler"`
}

// Buffer controla o armazenamento local enquanto a plataforma está fora de alcance.
type Buffer struct {
	// MaxBytes é o teto do conteúdo guardado (lotes já comprimidos). Ao passar dele, os lotes
	// mais antigos são descartados primeiro.
	MaxBytes int64 `json:"maxBytes"`
	// MaxAge descarta lotes mais velhos que isto. Mínimo 24 h (o agente precisa aguentar
	// um dia inteiro sem rede).
	MaxAge Duration `json:"maxAge"`
}

// Transport controla o envio à plataforma.
type Transport struct {
	RequestTimeout Duration `json:"requestTimeout"`
	// FlushInterval é a frequência com que o buffer é drenado.
	FlushInterval   Duration `json:"flushInterval"`
	BackoffBase     Duration `json:"backoffBase"`
	BackoffMax      Duration `json:"backoffMax"`
	BreakerFailures int      `json:"breakerFailures"`
	BreakerCooldown Duration `json:"breakerCooldown"`
}

// Scheduler controla o espalhamento das execuções.
type Scheduler struct {
	// Jitter é a fração do intervalo usada como variação aleatória (0,1 = ±10 %).
	Jitter float64 `json:"jitter"`
}

// Limites aplicados pela validação. Os intervalos de coleta (PRODUCT §7.5) entram com os
// coletores; aqui ficam só os do próprio agente.
const (
	MinBufferBytes     = 16 << 20  // 16 MiB
	MaxBufferBytes     = 4 << 30   // 4 GiB
	DefaultBufferBytes = 512 << 20 // 512 MiB
	MinBufferAge       = 24 * time.Hour
	MaxBufferAge       = 30 * 24 * time.Hour
	DefaultBufferAge   = 72 * time.Hour
	MinFlushInterval   = time.Second
	MaxJitter          = 0.5
)

// Default devolve a configuração padrão para o sistema operacional atual.
func Default() Config {
	return Config{
		DataDir:         defaultDataDir(),
		LogLevel:        "info",
		ShutdownTimeout: Duration(15 * time.Second),
		Buffer: Buffer{
			MaxBytes: DefaultBufferBytes,
			MaxAge:   Duration(DefaultBufferAge),
		},
		Transport: Transport{
			RequestTimeout:  Duration(30 * time.Second),
			FlushInterval:   Duration(5 * time.Second),
			BackoffBase:     Duration(time.Second),
			BackoffMax:      Duration(5 * time.Minute),
			BreakerFailures: 5,
			BreakerCooldown: Duration(30 * time.Second),
		},
		Scheduler: Scheduler{Jitter: 0.1},
	}
}

// DefaultPath é o caminho padrão do arquivo de configuração.
func DefaultPath() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(programData(), "AdvisorAgent", "agent.json")
	}
	return "/etc/advisor-agent/agent.json"
}

func defaultDataDir() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(programData(), "AdvisorAgent", "data")
	}
	return "/var/lib/advisor-agent"
}

func programData() string {
	if v := os.Getenv("ProgramData"); v != "" {
		return v
	}
	return `C:\ProgramData`
}

// Load lê o arquivo (se existir), aplica variáveis de ambiente e valida.
// Arquivo ausente não é erro: vale o padrão + ambiente.
func Load(path string, getenv func(string) string) (Config, error) {
	cfg := Default()
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		dec := json.NewDecoder(strings.NewReader(string(b)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&cfg); err != nil {
			return Config{}, fmt.Errorf("arquivo de configuração %s inválido: %w", path, err)
		}
	case errors.Is(err, os.ErrNotExist):
		// segue com o padrão
	default:
		return Config{}, fmt.Errorf("não foi possível ler %s: %w", path, err)
	}
	if err := applyEnv(&cfg, getenv); err != nil {
		return Config{}, err
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func applyEnv(c *Config, getenv func(string) string) error {
	str := func(name string, dst *string) {
		if v := getenv(name); v != "" {
			*dst = v
		}
	}
	dur := func(name string, dst *Duration) error {
		v := getenv(name)
		if v == "" {
			return nil
		}
		d, err := time.ParseDuration(v)
		if err != nil {
			return fmt.Errorf("variável %s: duração inválida %q", name, v)
		}
		*dst = Duration(d)
		return nil
	}
	str("ADVISOR_AGENT_PLATFORM_URL", &c.PlatformURL)
	str("ADVISOR_AGENT_DATA_DIR", &c.DataDir)
	str("ADVISOR_AGENT_LOG_LEVEL", &c.LogLevel)
	if v := getenv("ADVISOR_AGENT_BUFFER_MAX_BYTES"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return fmt.Errorf("variável ADVISOR_AGENT_BUFFER_MAX_BYTES: número inválido %q", v)
		}
		c.Buffer.MaxBytes = n
	}
	if err := dur("ADVISOR_AGENT_BUFFER_MAX_AGE", &c.Buffer.MaxAge); err != nil {
		return err
	}
	return dur("ADVISOR_AGENT_SHUTDOWN_TIMEOUT", &c.ShutdownTimeout)
}

// Validate confere todos os campos e junta os problemas numa única mensagem.
func (c Config) Validate() error {
	var errs []error
	add := func(format string, a ...any) { errs = append(errs, fmt.Errorf(format, a...)) }

	if err := ValidatePlatformURL(c.PlatformURL); err != nil {
		errs = append(errs, err)
	}
	if c.DataDir == "" {
		add("dataDir: obrigatório")
	} else if !filepath.IsAbs(c.DataDir) {
		add("dataDir: use caminho absoluto (recebido %q)", c.DataDir)
	}
	if _, err := levelOK(c.LogLevel); err != nil {
		add("logLevel: %v", err)
	}
	if c.ShutdownTimeout.D() < time.Second || c.ShutdownTimeout.D() > 5*time.Minute {
		add("shutdownTimeout: entre 1s e 5m (recebido %s)", c.ShutdownTimeout.D())
	}
	if c.Buffer.MaxBytes < MinBufferBytes || c.Buffer.MaxBytes > MaxBufferBytes {
		add("buffer.maxBytes: entre %d e %d bytes (recebido %d)", MinBufferBytes, int64(MaxBufferBytes), c.Buffer.MaxBytes)
	}
	if c.Buffer.MaxAge.D() < MinBufferAge || c.Buffer.MaxAge.D() > MaxBufferAge {
		add("buffer.maxAge: entre %s e %s (recebido %s)", MinBufferAge, MaxBufferAge, c.Buffer.MaxAge.D())
	}
	t := c.Transport
	if t.RequestTimeout.D() < time.Second || t.RequestTimeout.D() > 2*time.Minute {
		add("transport.requestTimeout: entre 1s e 2m (recebido %s)", t.RequestTimeout.D())
	}
	if t.FlushInterval.D() < MinFlushInterval || t.FlushInterval.D() > 10*time.Minute {
		add("transport.flushInterval: entre 1s e 10m (recebido %s)", t.FlushInterval.D())
	}
	if t.BackoffBase.D() < 100*time.Millisecond || t.BackoffBase.D() > t.BackoffMax.D() {
		add("transport.backoffBase: mínimo 100ms e menor que backoffMax")
	}
	if t.BackoffMax.D() > time.Hour {
		add("transport.backoffMax: no máximo 1h (recebido %s)", t.BackoffMax.D())
	}
	if t.BreakerFailures < 1 || t.BreakerFailures > 100 {
		add("transport.breakerFailures: entre 1 e 100 (recebido %d)", t.BreakerFailures)
	}
	if t.BreakerCooldown.D() < time.Second || t.BreakerCooldown.D() > time.Hour {
		add("transport.breakerCooldown: entre 1s e 1h (recebido %s)", t.BreakerCooldown.D())
	}
	if c.Scheduler.Jitter < 0 || c.Scheduler.Jitter > MaxJitter {
		add("scheduler.jitter: entre 0 e %.1f (recebido %g)", MaxJitter, c.Scheduler.Jitter)
	}
	if len(errs) == 0 {
		return nil
	}
	return fmt.Errorf("configuração inválida: %w", errors.Join(errs...))
}

func levelOK(s string) (string, error) {
	switch strings.ToLower(s) {
	case "debug", "info", "warn", "error":
		return s, nil
	}
	return "", fmt.Errorf("use debug, info, warn ou error (recebido %q)", s)
}

// ValidatePlatformURL exige HTTPS (porta de saída 443 por padrão, D-10). HTTP só para
// localhost, usado em testes. URL com usuário/senha, query ou fragmento é recusada para que
// nenhum segredo fique no arquivo de configuração.
func ValidatePlatformURL(raw string) error {
	if raw == "" {
		return errors.New("platformUrl: obrigatório (ex.: https://advisor-app.exemplo.com.br)")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("platformUrl: URL inválida")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("platformUrl: não use usuário, senha, query ou fragmento na URL")
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		if isLoopback(u.Hostname()) {
			return nil
		}
		return errors.New("platformUrl: use https (http só é aceito para localhost)")
	default:
		return fmt.Errorf("platformUrl: esquema %q não suportado; use https", u.Scheme)
	}
}

// isLoopback: localhost, *.localhost (RFC 6761, sempre resolve para a própria máquina) ou IP
// de loopback.
func isLoopback(host string) bool {
	host = strings.ToLower(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
