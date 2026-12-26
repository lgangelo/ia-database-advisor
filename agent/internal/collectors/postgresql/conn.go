package postgresql

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"advisor/agent/internal/logging"
)

// Modos de TLS aceitos (os mesmos nomes do libpq).
var sslModes = []string{"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}

// DefaultSSLMode é o padrão do libpq: tenta TLS e aceita sem, se o servidor não tiver.
const DefaultSSLMode = "prefer"

// Target é o destino de uma conexão.
type Target struct {
	Host     string
	Port     int    // 0 = 5432
	Database string // "" = postgres
	User     string
	Password logging.Secret
	SSLMode  string // "" = prefer
	AppName  string // "" = advisor-agent
}

// Validate confere os campos (mensagens em pt-BR).
func (t Target) Validate() error {
	switch {
	case strings.TrimSpace(t.Host) == "":
		return errors.New("informe o host do PostgreSQL")
	case strings.ContainsAny(t.Host, " /\\'\"="):
		return errors.New("host inválido")
	case t.Port < 0 || t.Port > 65535:
		return errors.New("porta inválida")
	case strings.TrimSpace(t.User) == "":
		return errors.New("informe o usuário de monitoramento")
	case t.Password.Reveal() == "":
		return errors.New("a senha não pode ser vazia")
	}
	if t.SSLMode != "" {
		ok := false
		for _, m := range sslModes {
			ok = ok || m == t.SSLMode
		}
		if !ok {
			return fmt.Errorf("sslmode inválido %q (use %s)", t.SSLMode, strings.Join(sslModes, ", "))
		}
	}
	return nil
}

func (t Target) database() string {
	if t.Database == "" {
		return "postgres"
	}
	return t.Database
}

// QueryTimeout é o teto de cada consulta (o papel de monitoramento também tem statement_timeout).
const QueryTimeout = 15 * time.Second

// config monta a configuração do pgx. A senha vai direto no campo, nunca numa string de conexão,
// e não se lê ~/.pgpass nem pg_service.conf.
func (t Target) config() (*pgx.ConnConfig, error) {
	port := t.Port
	if port == 0 {
		port = 5432
	}
	mode := t.SSLMode
	if mode == "" {
		mode = DefaultSSLMode
	}
	app := t.AppName
	if app == "" {
		app = "advisor-agent"
	}
	dsn := fmt.Sprintf("host=%s port=%d dbname=%s user=%s sslmode=%s connect_timeout=10 application_name=%s",
		quoteDSN(t.Host), port, quoteDSN(t.database()), quoteDSN(t.User), mode, quoteDSN(app))
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, scrub(err, t.Password.Reveal())
	}
	cfg.Password = t.Password.Reveal()
	// Defesa extra além do papel: sessão somente leitura e limites de tempo.
	cfg.RuntimeParams["default_transaction_read_only"] = "on"
	cfg.RuntimeParams["statement_timeout"] = strconv.Itoa(int(QueryTimeout / time.Millisecond))
	cfg.RuntimeParams["lock_timeout"] = "1000"
	// Protocolo simples: nada de prepared statement guardado no servidor (funciona com pgbouncer).
	cfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	return cfg, nil
}

// quoteDSN coloca um valor entre aspas simples no formato chave=valor do libpq.
func quoteDSN(s string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s) + "'"
}

// DB é a conexão com uma instância: uma conexão só, refeita quando cai.
type DB struct {
	t   Target
	cfg *pgx.ConnConfig

	mu   sync.Mutex
	conn *pgx.Conn
}

// Open valida o destino. A conexão é aberta na primeira consulta.
func Open(t Target) (*DB, error) {
	if err := t.Validate(); err != nil {
		return nil, err
	}
	cfg, err := t.config()
	if err != nil {
		return nil, err
	}
	return &DB{t: t, cfg: cfg}, nil
}

// Close fecha a conexão.
func (d *DB) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.conn == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := d.conn.Close(ctx)
	d.conn = nil
	return err
}

// Unencrypted diz se a conexão aberta sai desta máquina sem TLS: o modo padrão (prefer) aceita isso
// quando o servidor não oferece TLS. Sem conexão aberta, false.
func (d *DB) Unencrypted() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.conn != nil && plainOverNetwork(d.conn.PgConn().Conn())
}

func plainOverNetwork(c net.Conn) bool {
	if _, ok := c.(*tls.Conn); ok {
		return false
	}
	a, ok := c.RemoteAddr().(*net.TCPAddr) // socket local não é TCP
	if !ok || a.IP.IsLoopback() {
		return false
	}
	// O próprio endereço de rede desta máquina também não sai dela.
	l, ok := c.LocalAddr().(*net.TCPAddr)
	return !ok || !l.IP.Equal(a.IP)
}

// Query executa uma consulta no banco da conexão. database diferente do banco da conexão é
// recusado: todas as visões usadas cobrem a instância inteira a partir de um banco só.
func (d *DB) Query(ctx context.Context, database, query string) ([]Row, error) {
	if database != "" && database != d.t.database() {
		return nil, fmt.Errorf("o coletor PostgreSQL consulta só o banco da conexão (%s)", d.t.database())
	}
	ctx, cancel := context.WithTimeout(ctx, QueryTimeout)
	defer cancel()
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.conn == nil || d.conn.IsClosed() {
		c, err := pgx.ConnectConfig(ctx, d.cfg)
		if err != nil {
			return nil, scrub(err, d.t.Password.Reveal())
		}
		d.conn = c
	}
	rows, err := d.query(ctx, query)
	if err != nil {
		var pe *pgconn.PgError
		if !errors.As(err, &pe) { // falha de rede ou de protocolo: a próxima consulta reconecta
			_ = d.conn.Close(context.Background())
			d.conn = nil
		}
		return nil, scrub(err, d.t.Password.Reveal())
	}
	return rows, nil
}

func (d *DB) query(ctx context.Context, query string) ([]Row, error) {
	rs, err := d.conn.Query(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	fields := rs.FieldDescriptions()
	var out []Row
	for rs.Next() {
		vals, err := rs.Values()
		if err != nil {
			return nil, err
		}
		r := Row{}
		for i, f := range fields {
			r[strings.ToLower(f.Name)] = vals[i]
		}
		out = append(out, r)
	}
	return out, rs.Err()
}

// scrub tira a senha do texto do erro, se o driver a tiver repetido (não deveria), sem perder a
// cadeia de erros (Classify ainda enxerga PgError, timeout e erro de rede).
func scrub(err error, password string) error {
	if err == nil || password == "" || !strings.Contains(err.Error(), password) {
		return err
	}
	return &scrubbedError{msg: strings.ReplaceAll(err.Error(), password, logging.Redacted), err: err}
}

type scrubbedError struct {
	msg string
	err error
}

func (e *scrubbedError) Error() string { return e.msg }
func (e *scrubbedError) Unwrap() error { return e.err }

// isNetwork diz se o erro veio da rede (para Classify).
func isNetwork(err error) (timeout, ok bool) {
	var ne net.Error
	if errors.As(err, &ne) {
		return ne.Timeout(), true
	}
	var oe *net.OpError
	if errors.As(err, &oe) {
		return false, true
	}
	return false, false
}
