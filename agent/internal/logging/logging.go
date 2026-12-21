// Package logging cria o logger JSON do agente (log/slog da biblioteca padrão) com
// mascaramento de segredos.
//
// Duas defesas, independentes:
//   - valores do tipo Secret nunca saem em texto (String, GoString, JSON e slog);
//   - atributos cujo nome lembra segredo (password, token, secret, credential, dsn…) são
//     mascarados no ReplaceAttr, mesmo que alguém registre a string pura por engano.
package logging

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"strings"
)

// Redacted é o texto que substitui qualquer segredo no log.
const Redacted = "[REDACTED]"

// Secret guarda um valor sensível (credencial do agente, senha de banco, token de enrollment).
// Use Reveal() somente no ponto em que o valor é de fato necessário (ex.: assinar um request).
type Secret struct{ v string }

// NewSecret embrulha um valor sensível.
func NewSecret(v string) Secret { return Secret{v: v} }

// Reveal devolve o valor real. Nunca passe o resultado para o logger.
func (s Secret) Reveal() string { return s.v }

// Empty indica se o segredo está vazio.
func (s Secret) Empty() bool { return s.v == "" }

func (s Secret) String() string   { return Redacted }
func (s Secret) GoString() string { return Redacted }

// LogValue faz o slog gravar sempre o texto mascarado.
func (s Secret) LogValue() slog.Value { return slog.StringValue(Redacted) }

// MarshalJSON impede que o segredo vaze ao serializar uma struct de configuração.
func (s Secret) MarshalJSON() ([]byte, error) { return json.Marshal(Redacted) }

// UnmarshalJSON permite ler o segredo de um arquivo de configuração.
func (s *Secret) UnmarshalJSON(b []byte) error {
	var v string
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	s.v = v
	return nil
}

// Format cobre fmt.Printf("%v", s), "%s", "%q" etc.
func (s Secret) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, Redacted) }

// sensitiveKeys: trechos de nome de atributo que indicam conteúdo sensível (comparação sem
// diferenciar maiúsculas). "auth" cobre authorization; "dsn"/"connstr" cobrem strings de conexão.
var sensitiveKeys = []string{
	"password", "passwd", "pwd", "secret", "token", "credential", "apikey", "api_key",
	"authorization", "auth", "cookie", "dsn", "connstr", "connection_string", "private",
	"signature", "hmac",
}

// IsSensitiveKey informa se um nome de atributo deve ter o valor mascarado.
func IsSensitiveKey(key string) bool {
	k := strings.ToLower(key)
	for _, s := range sensitiveKeys {
		if strings.Contains(k, s) {
			return true
		}
	}
	return false
}

// Level converte o texto da configuração ("debug", "info", "warn", "error") em slog.Level.
func Level(s string) (slog.Level, error) {
	var l slog.Level
	if err := l.UnmarshalText([]byte(s)); err != nil {
		return 0, fmt.Errorf("nível de log inválido %q (use debug, info, warn ou error)", s)
	}
	return l, nil
}

// New cria o logger JSON com mascaramento. Cada linha leva service=advisor-agent e a versão.
func New(w io.Writer, level slog.Level, version string) *slog.Logger {
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level, ReplaceAttr: replaceAttr})
	return slog.New(h).With("service", "advisor-agent", "version", version)
}

func replaceAttr(_ []string, a slog.Attr) slog.Attr {
	if IsSensitiveKey(a.Key) {
		return slog.String(a.Key, Redacted)
	}
	if a.Value.Kind() == slog.KindString {
		a.Value = slog.StringValue(scrubURL(a.Value.String()))
	}
	return a
}

// scrubURL remove usuário/senha e query string de URLs gravadas no log
// (ex.: https://user:pass@host/x?token=y → https://host/x).
func scrubURL(s string) string {
	if !strings.Contains(s, "://") {
		return s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return s
	}
	if u.User == nil && u.RawQuery == "" && u.Fragment == "" {
		return s
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}
