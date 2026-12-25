package sqlserver

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
)

// Códigos estáveis de erro de coleta (agentErrorSchema: ^[A-Z][A-Z0-9_]*$).
const (
	CodeAuthFailed       = "AUTH_FAILED"
	CodePermissionDenied = "PERMISSION_DENIED"
	CodeTimeout          = "TIMEOUT"
	CodeConnection       = "CONNECTION_FAILED"
	CodeQuery            = "QUERY_FAILED"
	CodeUnsupported      = "UNSUPPORTED"
	// CodeQueryStoreOff: nenhum banco acessível tem o Query Store ligado.
	CodeQueryStoreOff = "QUERY_STORE_OFF"
)

// CollectError é a falha de um script, com o coletor e o banco em que rodava.
type CollectError struct {
	Collector string
	Database  string
	Err       error
}

func (e *CollectError) Error() string {
	where := e.Collector
	if e.Database != "" {
		where += " (banco " + e.Database + ")"
	}
	return where + ": " + e.Err.Error()
}

func (e *CollectError) Unwrap() error { return e.Err }

// Números de erro do SQL Server tratados como falta de permissão ou de acesso.
var permissionErrors = map[int32]bool{
	229:  true, // permissão negada no objeto
	230:  true, // permissão negada na coluna
	262:  true, // permissão negada no banco
	297:  true, // usuário sem permissão para a ação
	300:  true, // VIEW SERVER STATE / VIEW DATABASE STATE negada
	916:  true, // login sem acesso ao banco no contexto atual
	4060: true, // não foi possível abrir o banco pedido
}

// negativeSerial é o texto do crypto/x509 para certificado com serial negativo. O go-mssqldb junta
// o erro do TLS com %v, sem envolver o original: só dá para reconhecer pelo texto.
const negativeSerial = "x509: negative serial number"

// MsgNegativeSerial explica a causa, que quase sempre é o certificado autoassinado do 2017.
const MsgNegativeSerial = "o certificado TLS do SQL Server tem número de série negativo (certificado autoassinado padrão do SQL Server 2017); " +
	"este agente aceita esse formato, então confira se o binário é o oficial, ou instale um certificado próprio no SQL Server"

// Classify devolve o código estável e uma mensagem curta em pt-BR, sem SQL nem segredo.
func Classify(err error) (code, message string) {
	if err == nil {
		return "", ""
	}
	if strings.Contains(err.Error(), negativeSerial) {
		return CodeConnection, MsgNegativeSerial
	}
	// mssql.Error (go-mssqldb) implementa SQLErrorNumber; a interface evita depender do tipo.
	var me interface{ SQLErrorNumber() int32 }
	if errors.As(err, &me) {
		n := me.SQLErrorNumber()
		switch {
		case n == 18456:
			return CodeAuthFailed, "login recusado pelo SQL Server (usuário ou senha incorretos, ou login desabilitado)"
		case permissionErrors[n]:
			return CodePermissionDenied, fmt.Sprintf("permissão negada (erro %d); confira o script de usuário de monitoramento", n)
		default:
			return CodeQuery, fmt.Sprintf("o SQL Server recusou a consulta (erro %d)", n)
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return CodeTimeout, "a consulta passou do tempo limite"
	}
	var ne net.Error
	if errors.As(err, &ne) {
		if ne.Timeout() {
			return CodeTimeout, "tempo esgotado ao falar com o SQL Server"
		}
		return CodeConnection, "não foi possível conectar ao SQL Server"
	}
	var oe *net.OpError
	if errors.As(err, &oe) {
		return CodeConnection, "não foi possível conectar ao SQL Server"
	}
	return CodeQuery, "falha ao executar a coleta"
}
