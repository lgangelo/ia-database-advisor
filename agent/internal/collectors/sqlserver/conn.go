package sqlserver

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"time"

	mssql "github.com/microsoft/go-mssqldb"

	"advisor/agent/internal/logging"
)

// ErrIntegratedNotWindows: autenticação integrada pedida fora do Windows.
const ErrIntegratedNotWindows = "autenticação integrada do Windows só funciona com o agente rodando no Windows; neste sistema use um login SQL (-user)"

// Modos de criptografia da conexão (parâmetro encrypt do go-mssqldb).
const (
	EncryptTrue   = "true"   // TLS obrigatório (padrão)
	EncryptStrict = "strict" // TDS 8.0: TLS antes de qualquer pacote (SQL Server 2022+)
	EncryptFalse  = "false"  // só o login é criptografado (redes legadas; não recomendado)
)

// Target descreve como conectar a uma instância. A senha fica em logging.Secret: nunca sai em
// log, fmt ou JSON.
type Target struct {
	Host string
	// Port: 0 = 1433, ou a porta descoberta pelo SQL Browser quando Instance está preenchido.
	Port int
	// Instance: nome da instância nomeada (opcional).
	Instance string
	User     string
	Password logging.Secret
	// Integrated: autenticação integrada do Windows (SSPI), com a conta do processo; sem login
	// nem senha. Só no Windows.
	Integrated bool
	// Encrypt: EncryptTrue (padrão), EncryptStrict ou EncryptFalse.
	Encrypt string
	// TrustServerCertificate aceita certificado não verificável (autoassinado). Use só em
	// ambiente de teste ou com a cadeia validada por outro meio.
	TrustServerCertificate bool
	// AppName aparece em sys.dm_exec_sessions.program_name, para o DBA reconhecer o agente.
	AppName string
}

// Validate confere os campos obrigatórios.
func (t Target) Validate() error {
	switch {
	case strings.TrimSpace(t.Host) == "":
		return errors.New("informe o servidor (host)")
	case t.Port < 0 || t.Port > 65535:
		return fmt.Errorf("porta inválida: %d", t.Port)
	case t.Integrated && runtime.GOOS != "windows":
		return errors.New(ErrIntegratedNotWindows)
	case t.Integrated && (t.User != "" || !t.Password.Empty()):
		return errors.New("autenticação integrada do Windows não usa login nem senha")
	case t.Integrated:
	case strings.TrimSpace(t.User) == "":
		return errors.New("informe o login de monitoramento")
	case t.Password.Empty():
		return errors.New("informe a senha do login de monitoramento")
	}
	switch t.Encrypt {
	case "", EncryptTrue, EncryptStrict, EncryptFalse:
	default:
		return fmt.Errorf("encrypt inválido %q (use true, strict ou false)", t.Encrypt)
	}
	return nil
}

func (t Target) dsn() string {
	enc := t.Encrypt
	if enc == "" {
		enc = EncryptTrue
	}
	app := t.AppName
	if app == "" {
		app = "AI Database Advisor agent"
	}
	q := url.Values{}
	q.Set("database", "master")
	q.Set("encrypt", enc)
	q.Set("TrustServerCertificate", strconv.FormatBool(t.TrustServerCertificate))
	q.Set("app name", app)
	q.Set("dial timeout", "10")
	q.Set("keepAlive", "30")
	host := t.Host
	switch {
	case t.Port != 0:
		host = net.JoinHostPort(t.Host, strconv.Itoa(t.Port))
	case t.Instance == "":
		host = net.JoinHostPort(t.Host, "1433")
	}
	u := url.URL{Scheme: "sqlserver", Host: host}
	if t.Integrated {
		// Explícito: sem ele, uma falha do SSPI cairia em silêncio para login SQL vazio.
		q.Set("authenticator", "winsspi")
	} else {
		u.User = url.UserPassword(t.User, t.Password.Reveal())
	}
	u.RawQuery = q.Encode()
	if t.Instance != "" {
		u.Path = "/" + t.Instance
	}
	return u.String()
}

// DB é a conexão real (go-mssqldb) que implementa Querier.
type DB struct {
	db     *sql.DB
	secret string
}

// Open prepara o pool de conexões (no máximo 2) sem conectar ainda; a primeira consulta
// conecta. Nenhum erro devolvido contém a senha.
func Open(t Target) (*DB, error) {
	if err := t.Validate(); err != nil {
		return nil, err
	}
	d := &DB{secret: t.Password.Reveal()}
	conn, err := mssql.NewConnector(t.dsn())
	if err != nil {
		return nil, fmt.Errorf("parâmetros de conexão inválidos: %w", d.scrub(err))
	}
	d.db = sql.OpenDB(conn)
	d.db.SetMaxOpenConns(2)
	d.db.SetMaxIdleConns(1)
	d.db.SetConnMaxIdleTime(5 * time.Minute)
	d.db.SetConnMaxLifetime(time.Hour)
	return d, nil
}

// Close fecha o pool.
func (d *DB) Close() error { return d.db.Close() }

type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// Query executa um script. Com database preenchido, roda numa conexão dedicada no contexto
// desse banco (USE) e volta ao master antes de devolvê-la ao pool.
func (d *DB) Query(ctx context.Context, database, query string) ([]Row, error) {
	if database == "" {
		rows, err := d.query(ctx, d.db, query)
		return rows, d.scrub(err)
	}
	conn, err := d.db.Conn(ctx)
	if err != nil {
		return nil, d.scrub(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "USE "+QuoteName(database)); err != nil {
		return nil, d.scrub(err)
	}
	rows, qerr := d.query(ctx, conn, query)
	resetCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := conn.ExecContext(resetCtx, "USE [master]"); err != nil {
		// Não devolve ao pool uma conexão presa em outro banco.
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	}
	return rows, d.scrub(qerr)
}

func (d *DB) query(ctx context.Context, q queryer, query string) ([]Row, error) {
	rows, err := q.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []Row
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		r := make(Row, len(cols))
		for i, c := range cols {
			r[strings.ToLower(c)] = vals[i]
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// scrub tira a senha (crua e nas formas escapadas de URL) do texto do erro, mantendo a cadeia
// (errors.As continua achando o mssql.Error para a classificação).
func (d *DB) scrub(err error) error {
	if err == nil || d.secret == "" {
		return err
	}
	msg := err.Error()
	clean := msg
	for _, s := range secretForms(d.secret) {
		clean = strings.ReplaceAll(clean, s, logging.Redacted)
	}
	if clean == msg {
		return err
	}
	return &scrubbedError{msg: clean, err: err}
}

func secretForms(s string) []string {
	forms := []string{s, url.QueryEscape(s), url.PathEscape(s)}
	if _, enc, ok := strings.Cut(url.UserPassword("u", s).String(), ":"); ok {
		forms = append(forms, enc)
	}
	return forms
}

type scrubbedError struct {
	msg string
	err error
}

func (e *scrubbedError) Error() string { return e.msg }
func (e *scrubbedError) Unwrap() error { return e.err }
