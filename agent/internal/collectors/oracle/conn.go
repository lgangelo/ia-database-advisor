package oracle

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	go_ora "github.com/sijms/go-ora/v2"

	"advisor/agent/internal/logging"
)

// Modos de TLS: disable (TCP), require (TCPS sem conferir o certificado; só teste) e verify-full
// (TCPS conferindo certificado e nome).
var tlsModes = []string{"disable", "require", "verify-full"}

// DefaultPort é a porta padrão do listener.
const DefaultPort = 1521

// Target é o destino de uma conexão.
type Target struct {
	Host     string
	Port     int    // 0 = 1521
	Service  string // service name (ex.: FREEPDB1, ORCLCDB, FREE)
	User     string
	Password logging.Secret
	TLS      string // "" = disable
	// SYSDBA e NativeEncryption são só do db setup: entrar como administrador e exigir a criptografia
	// nativa do Oracle Net, para a senha nova não passar em texto pela rede.
	SYSDBA           bool
	NativeEncryption bool
}

// Validate confere os campos (mensagens em pt-BR).
// ServiceNamePattern é a lista permitida do service name: letras, números, ponto, sublinhado e
// hífen, começando por letra. A tela do app usa a mesma regra (oracleServiceNameSchema; um teste
// compara as duas): o valor entra num comando colado como root ou administrador, então nada de
// espaço, aspas, $, crase, ;, |, &, barra ou quebra de linha.
const ServiceNamePattern = `^[A-Za-z][A-Za-z0-9_.-]{0,127}$`

var serviceNameRe = regexp.MustCompile(ServiceNamePattern)

func (t Target) Validate() error {
	switch {
	case strings.TrimSpace(t.Host) == "":
		return errors.New("informe o host do Oracle")
	case strings.ContainsAny(t.Host, " /\\'\"=@?#"):
		return errors.New("host inválido")
	case t.Port < 0 || t.Port > 65535:
		return errors.New("porta inválida")
	case !serviceNameRe.MatchString(t.Service):
		return errors.New("informe o service name do Oracle em -service (ex.: ORCLPDB1): letras, números, ponto, _ ou -, começando por letra; o SID não é aceito")
	case strings.TrimSpace(t.User) == "":
		return errors.New("informe o usuário de monitoramento")
	case t.Password.Reveal() == "":
		return errors.New("a senha não pode ser vazia")
	}
	if t.TLS != "" {
		ok := false
		for _, m := range tlsModes {
			ok = ok || m == t.TLS
		}
		if !ok {
			return fmt.Errorf("-tls inválido %q (use %s)", t.TLS, strings.Join(tlsModes, ", "))
		}
	}
	return nil
}

// QueryTimeout é o teto de cada consulta.
const QueryTimeout = 15 * time.Second

// dsn monta a URL do go-ora. O trace do driver nunca é ligado (gravaria os pacotes).
func (t Target) dsn() string {
	port := t.Port
	if port == 0 {
		port = DefaultPort
	}
	opts := map[string]string{"CONNECTION TIMEOUT": "10", "PROGRAM": "advisor-agent"}
	switch t.TLS {
	case "require":
		opts["SSL"], opts["SSL VERIFY"] = "true", "false"
	case "verify-full":
		opts["SSL"], opts["SSL VERIFY"] = "true", "true"
	}
	if t.SYSDBA {
		opts["DBA PRIVILEGE"] = "SYSDBA"
	}
	if t.NativeEncryption {
		opts["ENCRYPTION"] = "REQUIRED"
	}
	return go_ora.BuildUrl(t.Host, port, t.Service, t.User, t.Password.Reveal(), opts)
}

// DB é a conexão com uma instância: uma conexão só, refeita pelo database/sql quando cai.
type DB struct {
	t  Target
	mu sync.Mutex
	db *sql.DB
}

// Open valida o destino. A conexão é aberta na primeira consulta.
func Open(t Target) (*DB, error) {
	if err := t.Validate(); err != nil {
		return nil, err
	}
	db, err := sql.Open("oracle", t.dsn())
	if err != nil {
		return nil, scrub(err, t.Password.Reveal())
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(time.Hour)
	return &DB{t: t, db: db}, nil
}

// Close fecha a conexão.
func (d *DB) Close() error { return d.db.Close() }

// Query executa uma consulta somente leitura.
func (d *DB) Query(ctx context.Context, query string) ([]Row, error) {
	ctx, cancel := context.WithTimeout(ctx, QueryTimeout)
	defer cancel()
	d.mu.Lock()
	defer d.mu.Unlock()
	rows, err := d.db.QueryContext(ctx, query)
	if err != nil {
		return nil, scrub(err, d.t.Password.Reveal())
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, scrub(err, d.t.Password.Reveal())
	}
	var out []Row
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, scrub(err, d.t.Password.Reveal())
		}
		r := Row{}
		for i, c := range cols {
			r[strings.ToLower(c)] = vals[i]
		}
		out = append(out, r)
	}
	return out, scrub(rows.Err(), d.t.Password.Reveal())
}

// scrub tira a senha do texto do erro (inclusive escapada na URL), sem perder a cadeia de erros.
func scrub(err error, password string) error {
	if err == nil || password == "" {
		return err
	}
	msg := err.Error()
	for _, p := range []string{password, pathEscape(password)} {
		msg = strings.ReplaceAll(msg, p, logging.Redacted)
	}
	if msg == err.Error() {
		return err
	}
	return &scrubbedError{msg: msg, err: err}
}

func pathEscape(s string) string {
	u := go_ora.BuildUrl("h", 1, "s", "u", s, nil)
	_, rest, _ := strings.Cut(u, "oracle://u:")
	p, _, _ := strings.Cut(rest, "@h:1/")
	return p
}

type scrubbedError struct {
	msg string
	err error
}

func (e *scrubbedError) Error() string { return e.msg }
func (e *scrubbedError) Unwrap() error { return e.err }
