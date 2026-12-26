package sqlserver

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

// Versões suportadas — padrão PROVISÓRIO até a decisão P-27 (DECISIONS T-62): as versões do
// SQL Server ainda com suporte da Microsoft em dezembro de 2026. Testadas contra a mais antiga
// (2017) e a mais recente (2025) no vm-test.sh.
const (
	MinSupportedMajor = 14 // SQL Server 2017
	MaxTestedMajor    = 17 // SQL Server 2025
)

var productNames = map[int]string{14: "SQL Server 2017", 15: "SQL Server 2019", 16: "SQL Server 2022", 17: "SQL Server 2025"}

// ProductName devolve o nome comercial de uma versão principal.
func ProductName(major int) string {
	if n, ok := productNames[major]; ok {
		return n
	}
	return fmt.Sprintf("SQL Server %d.x", major)
}

// Version é SERVERPROPERTY('ProductVersion'), ex.: 15.0.4415.2.
type Version struct {
	Major, Minor, Build int
	Raw                 string
}

// ParseVersion lê "15.0.4415.2".
func ParseVersion(s string) (Version, error) {
	v := Version{Raw: strings.TrimSpace(s)}
	parts := strings.Split(v.Raw, ".")
	if len(parts) < 2 {
		return v, fmt.Errorf("versão do SQL Server inválida: %q", s)
	}
	nums := make([]int, 3)
	for i := 0; i < 3 && i < len(parts); i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil {
			return v, fmt.Errorf("versão do SQL Server inválida: %q", s)
		}
		nums[i] = n
	}
	v.Major, v.Minor, v.Build = nums[0], nums[1], nums[2]
	return v, nil
}

// Estados de sys.databases.state que o agente nomeia. A plataforma tem a mesma lista
// (packages/contracts/src/sqlserver-codes.ts).
const (
	DatabaseOnline       = 0
	databaseStateUnknown = -1
)

var databaseStateNames = map[int]string{
	0: "ONLINE", 1: "RESTORING", 2: "RECOVERING", 3: "RECOVERY_PENDING", 4: "SUSPECT", 5: "EMERGENCY", 6: "OFFLINE",
}

// Database é um banco visto pelo login, em qualquer estado.
type Database struct {
	ID           int
	Name         string
	State        int // sys.databases.state; databaseStateUnknown = não informado
	ReadOnly     bool
	HasAccess    bool
	QueryStoreOn bool
}

// Online diz se o banco responde a consultas.
func (d Database) Online() bool { return d.State == DatabaseOnline }

// StateName é o nome do estado, como em state_desc.
func (d Database) StateName() string {
	if n, ok := databaseStateNames[d.State]; ok {
		return n
	}
	return fmt.Sprintf("estado %d", d.State)
}

// Capabilities é o que o agente sabe da instância (E09-14).
type Capabilities struct {
	Version       Version
	ProductLevel  string // RTM, SP1…
	UpdateLevel   string // CU…
	Edition       string // texto de SERVERPROPERTY('Edition')
	EngineEdition int
	HadrEnabled   bool
	Login         string
	Sysadmin      bool
	Permissions   map[string]bool // permissões efetivas no servidor (maiúsculas)
	Databases     []Database
}

// OnlineDatabases são os bancos que respondem a consultas.
func (c Capabilities) OnlineDatabases() []Database {
	var out []Database
	for _, d := range c.Databases {
		if d.Online() {
			out = append(out, d)
		}
	}
	return out
}

// QueryStoreDatabases são os bancos online com Query Store ligado pelo cliente e acessíveis ao login.
func (c Capabilities) QueryStoreDatabases() []Database {
	var out []Database
	for _, d := range c.Databases {
		if d.Online() && d.QueryStoreOn && d.HasAccess {
			out = append(out, d)
		}
	}
	return out
}

// Engine editions de SERVERPROPERTY('EngineEdition') aceitas: 2 Standard, 3 Enterprise
// (inclui Developer e Evaluation), 4 Express. As demais são serviços de nuvem ou produtos
// diferentes (Azure SQL Database, Managed Instance, Azure SQL Edge, Synapse…), ainda não suportados.
var supportedEngineEditions = map[int]bool{2: true, 3: true, 4: true}

// Problem é um impedimento para coletar.
type Problem struct {
	Code    string // UNSUPPORTED_VERSION, UNSUPPORTED_EDITION
	Message string
}

// Check aponta versão e edição não suportadas.
func (c Capabilities) Check() []Problem {
	var out []Problem
	if c.Version.Major < MinSupportedMajor {
		out = append(out, Problem{"UNSUPPORTED_VERSION", fmt.Sprintf(
			"%s (%s) não é suportado: a versão mínima é %s (padrão provisório, P-27)",
			ProductName(c.Version.Major), c.Version.Raw, ProductName(MinSupportedMajor))})
	}
	if !supportedEngineEditions[c.EngineEdition] {
		out = append(out, Problem{"UNSUPPORTED_EDITION", fmt.Sprintf(
			"edição não suportada: %s (EngineEdition %d); o agente coleta SQL Server instalado (Express, Standard, Enterprise ou Developer)",
			c.Edition, c.EngineEdition)})
	}
	return out
}

// Warnings são avisos que não impedem a coleta.
func (c Capabilities) Warnings() []string {
	var out []string
	if c.Version.Major > MaxTestedMajor {
		out = append(out, fmt.Sprintf("%s ainda não foi testado com este agente; a coleta usa as regras de %s",
			c.Version.Raw, ProductName(MaxTestedMajor)))
	}
	if c.Sysadmin {
		out = append(out, "o login é sysadmin: funciona, mas use um login só com as permissões do script de usuário de monitoramento")
	}
	noAccess := 0
	var down []string
	for _, d := range c.Databases {
		if !d.Online() {
			down = append(down, d.Name+" ("+d.StateName()+")")
		} else if !d.HasAccess {
			noAccess++
		}
	}
	if len(down) > 0 {
		out = append(out, "banco(s) fora de ONLINE, só o estado é coletado: "+strings.Join(down, ", "))
	}
	if noAccess > 0 {
		out = append(out, fmt.Sprintf("%d banco(s) online sem acesso para o login (o Query Store deles não será lido)", noAccess))
	}
	return out
}

// Permission é uma permissão de servidor exigida pelo coletor.
type Permission struct {
	Name string
	// Satisfied: nomes que, se presentes, cumprem a exigência (a própria e as que a implicam).
	Satisfied []string
	Why       string
}

// RequiredPermissions são as permissões de servidor que o coletor precisa em cada versão. A
// mesma lista está nos scripts de agent/scripts/grants/sqlserver (TestGrantScriptsMatchRequired).
func RequiredPermissions(major int) []Permission {
	const dmvs = "ler as DMVs de sessões, waits, locks, arquivos, contadores e a sessão system_health"
	state := perm("VIEW SERVER STATE", dmvs, "VIEW SERVER STATE", "CONTROL SERVER")
	if major >= 16 {
		state = perm("VIEW SERVER PERFORMANCE STATE", dmvs,
			"VIEW SERVER PERFORMANCE STATE", "VIEW SERVER STATE", "CONTROL SERVER")
	}
	return []Permission{
		state,
		perm("CONNECT ANY DATABASE", "entrar em cada banco para ler o Query Store, sem criar usuário banco a banco",
			"CONNECT ANY DATABASE", "CONTROL SERVER"),
		perm("VIEW ANY DATABASE", "listar os bancos da instância", "VIEW ANY DATABASE", "CONTROL SERVER"),
	}
}

func perm(name, why string, satisfied ...string) Permission {
	return Permission{Name: name, Satisfied: satisfied, Why: why}
}

// MissingPermissions devolve as permissões exigidas que o login não tem. Sysadmin tem todas.
func (c Capabilities) MissingPermissions() []Permission {
	if c.Sysadmin {
		return nil
	}
	var out []Permission
	for _, p := range RequiredPermissions(c.Version.Major) {
		ok := false
		for _, s := range p.Satisfied {
			if c.Permissions[s] {
				ok = true
				break
			}
		}
		if !ok {
			out = append(out, p)
		}
	}
	return out
}

// GrantStatements devolve o GRANT exato de cada permissão faltante para o login.
func GrantStatements(login string, missing []Permission) []string {
	out := make([]string, 0, len(missing))
	for _, p := range missing {
		out = append(out, fmt.Sprintf("GRANT %s TO %s;", p.Name, QuoteName(login)))
	}
	return out
}

// QuoteName põe um identificador entre colchetes, como QUOTENAME().
func QuoteName(s string) string { return "[" + strings.ReplaceAll(s, "]", "]]") + "]" }

// Detect lê versão, edição, login, permissões e bancos (instance.sql, permissions.sql e
// databases.sql). Esses scripts só usam objetos públicos: funcionam sem as permissões de
// monitoramento, para o agente poder dizer o que falta.
func Detect(ctx context.Context, q Querier, s map[string]Script) (Capabilities, error) {
	var c Capabilities
	rows, err := run(ctx, q, s, "sqlserver.instance", "")
	if err != nil {
		return c, err
	}
	if len(rows) != 1 {
		return c, fmt.Errorf("sqlserver.instance: esperada 1 linha, vieram %d", len(rows))
	}
	r := rows[0]
	if c.Version, err = ParseVersion(str(r["product_version"])); err != nil {
		return c, err
	}
	c.ProductLevel = str(r["product_level"])
	c.UpdateLevel = str(r["product_update_level"])
	c.Edition = str(r["edition"])
	ee, _ := num(r["engine_edition"])
	c.EngineEdition = int(ee)
	c.HadrEnabled = flag(r["hadr_enabled"])
	c.Login = str(r["login_name"])
	c.Sysadmin = flag(r["is_sysadmin"])

	rows, err = run(ctx, q, s, "sqlserver.permissions", "")
	if err != nil {
		return c, err
	}
	c.Permissions = map[string]bool{}
	for _, r := range rows {
		c.Permissions[strings.ToUpper(strings.TrimSpace(str(r["permission_name"])))] = true
	}

	rows, err = run(ctx, q, s, "sqlserver.databases", "")
	if err != nil {
		return c, err
	}
	for _, r := range rows {
		id, _ := num(r["database_id"])
		d := Database{ID: int(id), Name: str(r["database_name"]), State: databaseStateUnknown}
		if st, ok := num(r["state"]); ok {
			d.State = int(st)
		}
		d.ReadOnly = flag(r["is_read_only"])
		d.HasAccess = flag(r["has_access"])
		d.QueryStoreOn = flag(r["query_store_on"])
		c.Databases = append(c.Databases, d)
	}
	return c, nil
}

// Querier executa um script. database vazio = banco padrão da conexão (master).
type Querier interface {
	Query(ctx context.Context, database, query string) ([]Row, error)
}

func run(ctx context.Context, q Querier, s map[string]Script, collector, database string) ([]Row, error) {
	sc, ok := s[collector]
	if !ok {
		return nil, fmt.Errorf("script do coletor %s não encontrado", collector)
	}
	if d, ok := queryTimeout[collector]; ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, d)
		defer cancel()
	}
	rows, err := q.Query(ctx, database, sc.Text)
	if err != nil {
		return nil, &CollectError{Collector: collector, Database: database, Err: err}
	}
	return rows, nil
}
