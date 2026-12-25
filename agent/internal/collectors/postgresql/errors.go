package postgresql

import (
	"context"
	"errors"
	"regexp"
	"strings"
)

// Códigos estáveis de erro de coleta (agentErrorSchema: ^[A-Z][A-Z0-9_]*$). Os mesmos do
// coletor SQL Server.
const (
	CodeAuthFailed       = "AUTH_FAILED"
	CodePermissionDenied = "PERMISSION_DENIED"
	CodeTimeout          = "TIMEOUT"
	CodeConnection       = "CONNECTION_FAILED"
	CodeQuery            = "QUERY_FAILED"
	CodeUnsupported      = "UNSUPPORTED"
	// CodeExtensionMissing: o pg_stat_statements não está instalado no banco da conexão.
	CodeExtensionMissing = "EXTENSION_MISSING"
)

// CollectError é a falha de um script, com o coletor em que rodava.
type CollectError struct {
	Collector string
	Err       error
}

func (e *CollectError) Error() string { return e.Collector + ": " + RedactSQL(e.Err.Error()) }
func (e *CollectError) Unwrap() error { return e.Err }

// sqlStater é implementado por *pgconn.PgError (e pelo erro dos resultados gravados).
type sqlStater interface{ SQLState() string }

// SQLState devolve o código SQLSTATE do erro ("" se não veio do servidor).
func SQLState(err error) string {
	var s sqlStater
	if errors.As(err, &s) {
		return s.SQLState()
	}
	return ""
}

// Classify devolve o código estável e uma mensagem curta em pt-BR, sem SQL, dado ou segredo.
// O texto do servidor (message, detail, where) não entra: pode citar valores das tabelas.
func Classify(err error) (code, message string) {
	if err == nil {
		return "", ""
	}
	switch st := SQLState(err); {
	case st == "28P01" || st == "28000":
		return CodeAuthFailed, "login recusado pelo PostgreSQL (usuário ou senha incorretos, ou o pg_hba.conf não libera este endereço)"
	case st == "42501":
		return CodePermissionDenied, "permissão negada (SQLSTATE 42501); confira o script de usuário de monitoramento (pg_monitor)"
	case st == "57014":
		return CodeTimeout, "a consulta passou do tempo limite (statement_timeout)"
	case st == "55P03":
		return CodeTimeout, "a consulta esperou lock além do limite (lock_timeout)"
	case st == "3D000":
		return CodeConnection, "o banco da conexão não existe"
	case st == "53300":
		return CodeConnection, "o PostgreSQL recusou a conexão: limite de conexões atingido"
	case strings.HasPrefix(st, "08"):
		return CodeConnection, "falha de conexão com o PostgreSQL (SQLSTATE " + st + ")"
	case st != "":
		return CodeQuery, "o PostgreSQL recusou a consulta (SQLSTATE " + st + ")"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return CodeTimeout, "a consulta passou do tempo limite"
	}
	if timeout, ok := isNetwork(err); ok {
		if timeout {
			return CodeTimeout, "tempo esgotado ao falar com o PostgreSQL"
		}
		return CodeConnection, "não foi possível conectar ao PostgreSQL"
	}
	if strings.Contains(err.Error(), "failed to connect") {
		return CodeConnection, "não foi possível conectar ao PostgreSQL"
	}
	return CodeQuery, "falha ao executar a coleta"
}

// Trechos de SQL que podem carregar dados: literais de texto ('…', E'…', $tag$…$tag$) e números.
var (
	reDollar  = regexp.MustCompile(`\$([A-Za-z_][A-Za-z0-9_]*)?\$`)
	reString  = regexp.MustCompile(`(?s)[EeBbXxNn]?'(?:[^'\\]|''|\\.)*'`)
	reNumber  = regexp.MustCompile(`\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`)
	reSpacing = regexp.MustCompile(`\s+`)
)

// RedactSQL troca literais de texto e números por "?" em qualquer texto que possa conter SQL
// (mensagens de erro do servidor, por exemplo). O agente nunca lê o texto das queries dos
// clientes (pg_stat_activity.query e o texto do pg_stat_statements ficam de fora dos scripts);
// isto é a segunda barreira, para o caso de algum texto de SQL chegar a um log.
func RedactSQL(s string) string {
	s = redactDollarQuoted(s)
	s = reString.ReplaceAllString(s, "?")
	s = reNumber.ReplaceAllString(s, "?")
	return strings.TrimSpace(reSpacing.ReplaceAllString(s, " "))
}

// redactDollarQuoted troca blocos $tag$…$tag$ por "?". Sem fechamento, troca até o fim.
func redactDollarQuoted(s string) string {
	var b strings.Builder
	for {
		loc := reDollar.FindStringIndex(s)
		if loc == nil {
			b.WriteString(s)
			return b.String()
		}
		tag := s[loc[0]:loc[1]]
		b.WriteString(s[:loc[0]])
		rest := s[loc[1]:]
		end := strings.Index(rest, tag)
		b.WriteString("?")
		if end < 0 {
			return b.String()
		}
		s = rest[end+len(tag):]
	}
}
