package oracle

import (
	"context"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"

	"github.com/sijms/go-ora/v2/network"
)

// Códigos estáveis de erro de coleta (agentErrorSchema: ^[A-Z][A-Z0-9_]*$). Os mesmos dos
// coletores SQL Server e PostgreSQL.
const (
	CodeAuthFailed       = "AUTH_FAILED"
	CodePermissionDenied = "PERMISSION_DENIED"
	CodeTimeout          = "TIMEOUT"
	CodeConnection       = "CONNECTION_FAILED"
	CodeQuery            = "QUERY_FAILED"
	CodeUnsupported      = "UNSUPPORTED"
)

// CollectError é a falha de um script, com o coletor em que rodava.
type CollectError struct {
	Collector string
	Err       error
}

func (e *CollectError) Error() string { return e.Collector + ": " + RedactSQL(e.Err.Error()) }
func (e *CollectError) Unwrap() error { return e.Err }

// OraCode devolve o número do erro ORA- (0 se o erro não veio do servidor).
func OraCode(err error) int {
	var oe *network.OracleError
	if errors.As(err, &oe) {
		return oe.ErrCode
	}
	return 0
}

// Classify devolve o código estável e uma mensagem curta em pt-BR, sem SQL, dado ou segredo.
// O texto do servidor não entra: pode citar valores.
func Classify(err error) (code, message string) {
	if err == nil {
		return "", ""
	}
	switch n := OraCode(err); n {
	case 0:
	case 1017:
		return CodeAuthFailed, "login recusado pelo Oracle (usuário ou senha incorretos, ORA-01017)"
	case 28000:
		return CodeAuthFailed, "a conta do usuário de monitoramento está bloqueada (ORA-28000)"
	case 28001:
		return CodeAuthFailed, "a senha do usuário de monitoramento expirou (ORA-28001)"
	case 1045:
		return CodePermissionDenied, "o usuário não tem CREATE SESSION (ORA-01045); rode o script de usuário de monitoramento"
	case 942:
		return CodePermissionDenied, "view do dicionário inexistente ou sem SELECT (ORA-00942); rode o script de usuário de monitoramento"
	case 1031:
		return CodePermissionDenied, "privilégios insuficientes (ORA-01031); rode o script de usuário de monitoramento"
	case 1013:
		return CodeTimeout, "a consulta passou do tempo limite e foi cancelada (ORA-01013)"
	case 12170:
		return CodeTimeout, "tempo esgotado ao conectar no Oracle (ORA-12170)"
	case 12514, 12505:
		return CodeConnection, fmt.Sprintf("o listener não conhece o serviço informado (ORA-%05d); confira -service", n)
	case 1033, 1034, 1089, 1090:
		return CodeConnection, fmt.Sprintf("a instância Oracle não está aberta (ORA-%05d)", n)
	case 18, 20:
		return CodeConnection, fmt.Sprintf("o Oracle recusou a conexão: limite de sessões ou processos atingido (ORA-%05d)", n)
	default:
		if n >= 12500 && n < 12700 {
			return CodeConnection, fmt.Sprintf("falha de conexão com o Oracle (ORA-%05d)", n)
		}
		return CodeQuery, fmt.Sprintf("o Oracle recusou a consulta (ORA-%05d)", n)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return CodeTimeout, "a consulta passou do tempo limite"
	}
	var ne net.Error
	if errors.As(err, &ne) {
		if ne.Timeout() {
			return CodeTimeout, "tempo esgotado ao falar com o Oracle"
		}
		return CodeConnection, "não foi possível conectar ao Oracle"
	}
	var oe *net.OpError
	if errors.As(err, &oe) || strings.Contains(err.Error(), "dial tcp") || strings.Contains(err.Error(), "connection refused") {
		return CodeConnection, "não foi possível conectar ao Oracle"
	}
	return CodeQuery, "falha ao executar a coleta"
}

var (
	reOraCode = regexp.MustCompile(`ORA-(\d{5})`)
	reString  = regexp.MustCompile(`(?s)[Nn]?[Qq]?'(?:[^']|'')*'`)
	reNumber  = regexp.MustCompile(`\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`)
	reSpacing = regexp.MustCompile(`\s+`)
)

// RedactSQL troca literais de texto e números por "?" em qualquer texto que possa conter SQL
// (mensagens de erro do servidor), mantendo os códigos ORA-NNNNN. O agente nunca lê o texto das
// consultas dos clientes; isto é a segunda barreira, para o caso de algum texto chegar a um log.
func RedactSQL(s string) string {
	codes := reOraCode.FindAllString(s, -1)
	s = reOraCode.ReplaceAllString(s, "ORA-\x00")
	s = reString.ReplaceAllString(s, "?")
	s = reNumber.ReplaceAllString(s, "?")
	for _, c := range codes {
		s = strings.Replace(s, "ORA-\x00", c, 1)
	}
	return strings.TrimSpace(reSpacing.ReplaceAllString(s, " "))
}
