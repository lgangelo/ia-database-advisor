package postgresql

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

// Versões suportadas (DECISIONS D-17): as que têm suporte da comunidade PostgreSQL, 15 a 19 em
// dezembro de 2026 (o 19 saiu em 19/11/2026; o 14 saiu do suporte em novembro de 2026).
const (
	MinSupportedMajor = 15
	MaxTestedMajor    = 19
)

// Version é a versão do servidor (server_version_num 170002 → 17.2).
type Version struct {
	Major int
	Minor int
	Num   int    // server_version_num
	Raw   string // server_version (ex.: "17.2 (Debian 17.2-1.pgdg120+1)")
}

// ParseVersionNum lê server_version_num (10 em diante: MMmmmm).
func ParseVersionNum(num int, raw string) (Version, error) {
	if num < 100000 {
		return Version{}, fmt.Errorf("versão do PostgreSQL não reconhecida: %d", num)
	}
	return Version{Major: num / 10000, Minor: num % 10000, Num: num, Raw: raw}, nil
}

// Database é um banco que aceita conexão.
type Database struct {
	Name      string
	HasAccess bool // o login tem CONNECT
}

// Capabilities é o que o agente sabe da instância e do login de monitoramento.
type Capabilities struct {
	Version        Version
	Login          string
	Superuser      bool
	PgMonitor      bool
	PgReadAllStats bool
	InRecovery     bool // réplica (hot standby)
	Database       string
	MaxConnections int
	BlockSize      int
	PgssSchema     string // "" = pg_stat_statements não instalado no banco da conexão
	PgssVersion    string
	Databases      []Database
	Unencrypted    bool // conexão pela rede sem TLS (DB.Unencrypted)
}

// Problem é um motivo para não coletar.
type Problem struct {
	Code    string
	Message string
}

// Check devolve os motivos para não coletar (versão fora do suportado).
func (c Capabilities) Check() []Problem {
	if c.Version.Major < MinSupportedMajor {
		return []Problem{{Code: "UNSUPPORTED_VERSION", Message: fmt.Sprintf(
			"PostgreSQL %d não é suportado: a versão mínima é %d (versões com suporte da comunidade)", c.Version.Major, MinSupportedMajor)}}
	}
	return nil
}

// Warnings são avisos que não impedem a coleta.
func (c Capabilities) Warnings() []string {
	var w []string
	if c.Unencrypted {
		w = append(w, "a conexão com este servidor passa pela rede sem criptografia: quem estiver no caminho pode ler as medidas e os nomes de bancos e tabelas. "+
			"Ligue o ssl no PostgreSQL e cadastre de novo com db add -sslmode require (ou verify-full, que também confere se o servidor é o verdadeiro)")
	}
	if c.Version.Major > MaxTestedMajor {
		w = append(w, fmt.Sprintf("PostgreSQL %d é mais novo que a última versão testada (%d); a coleta segue, mas avise o suporte se algo faltar", c.Version.Major, MaxTestedMajor))
	}
	if c.Superuser {
		w = append(w, "o login de monitoramento é superusuário; use um papel dedicado só com pg_monitor (script de usuário de monitoramento)")
	}
	if c.PgssSchema == "" {
		w = append(w, "pg_stat_statements não está instalado no banco da conexão: sem duração média das queries (o agente não instala extensões)")
	}
	if c.InRecovery {
		w = append(w, "a instância é uma réplica (hot standby): os contadores refletem só as leituras feitas nela")
	}
	return w
}

// Permission é uma permissão exigida pelo coletor.
type Permission struct {
	Name      string
	Satisfied bool
	Why       string
}

// RequiredPermissions lista o que o login de monitoramento precisa. É a mesma coisa em todas as
// versões suportadas; os scripts de agent/scripts/grants/postgresql concedem exatamente isto
// (TestGrantScriptsMatchRequired).
func (c Capabilities) RequiredPermissions() []Permission {
	return []Permission{{
		Name:      "pg_monitor",
		Satisfied: c.Superuser || c.PgMonitor,
		Why:       "ver o estado das sessões de todos os usuários, locks, tamanho dos bancos e pg_stat_statements",
	}}
}

// MissingPermissions devolve as permissões que faltam.
func (c Capabilities) MissingPermissions() []Permission {
	var out []Permission
	for _, p := range c.RequiredPermissions() {
		if !p.Satisfied {
			out = append(out, p)
		}
	}
	return out
}

// GrantStatements monta os comandos exatos que dão o que falta ao login.
func GrantStatements(login string, missing []Permission) []string {
	var out []string
	for _, p := range missing {
		out = append(out, "GRANT "+p.Name+" TO "+QuoteIdent(login)+";")
	}
	return out
}

// QuoteIdent coloca um identificador entre aspas duplas (como quote_ident).
func QuoteIdent(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

// Querier executa uma consulta. database vazio = banco da conexão.
type Querier interface {
	Query(ctx context.Context, database, query string) ([]Row, error)
}

// Detect lê versão, papel de monitoramento, extensão e bancos.
func Detect(ctx context.Context, q Querier, s map[string]Script) (Capabilities, error) {
	var c Capabilities
	rows, err := run(ctx, q, s, "postgresql.instance", nil)
	if err != nil {
		return c, err
	}
	if len(rows) != 1 {
		return c, fmt.Errorf("postgresql.instance: esperada 1 linha, vieram %d", len(rows))
	}
	r := rows[0]
	vn, _ := num(r["server_version_num"])
	if c.Version, err = ParseVersionNum(int(vn), str(r["server_version"])); err != nil {
		return c, err
	}
	c.Login = str(r["login"])
	c.Superuser = flag(r["superuser"])
	c.PgMonitor = flag(r["pg_monitor"])
	c.PgReadAllStats = flag(r["pg_read_all_stats"])
	c.InRecovery = flag(r["in_recovery"])
	c.Database = str(r["database"])
	mc, _ := num(r["max_connections"])
	c.MaxConnections = int(mc)
	bs, _ := num(r["block_size"])
	c.BlockSize = int(bs)
	c.PgssSchema = str(r["pgss_schema"])
	c.PgssVersion = str(r["pgss_version"])
	if e, ok := q.(interface{ Unencrypted() bool }); ok {
		c.Unencrypted = e.Unencrypted()
	}

	rows, err = run(ctx, q, s, "postgresql.databases", nil)
	if err != nil {
		return c, err
	}
	for _, r := range rows {
		c.Databases = append(c.Databases, Database{Name: str(r["database"]), HasAccess: flag(r["has_access"])})
	}
	return c, nil
}

// pgssPlaceholder é trocado pelo schema da extensão em statements.sql.
const pgssPlaceholder = "@pgss_schema@"

// run executa o script do coletor; vars troca marcadores do texto (ex.: o schema da extensão).
func run(ctx context.Context, q Querier, s map[string]Script, collector string, vars map[string]string) ([]Row, error) {
	sc, ok := s[collector]
	if !ok {
		return nil, fmt.Errorf("script do coletor %s não encontrado", collector)
	}
	text := sc.Text
	for k, v := range vars {
		text = strings.ReplaceAll(text, k, v)
	}
	rows, err := q.Query(ctx, "", text)
	if err != nil {
		return nil, &CollectError{Collector: collector, Err: err}
	}
	return rows, nil
}

// MajorName devolve "PostgreSQL 17".
func MajorName(major int) string { return "PostgreSQL " + strconv.Itoa(major) }
