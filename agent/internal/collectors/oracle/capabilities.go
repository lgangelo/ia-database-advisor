package oracle

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

// Versões suportadas (D-17): 19c, 21c e 26ai, que se identifica como 23.26 (a 23ai, 23.4 a 23.9,
// foi substituída pela 26ai via Release Update).
const (
	MinSupportedMajor = 19
	MaxTestedMajor    = 23
	Min23Minor        = 26
)

// Version é a versão do servidor (V$INSTANCE.VERSION_FULL, ex.: 19.21.0.0.0 ou 23.26.0.0.0).
type Version struct {
	Major int
	Minor int
	Raw   string
}

// ParseVersion lê VERSION_FULL.
func ParseVersion(raw string) (Version, error) {
	parts := strings.Split(strings.TrimSpace(raw), ".")
	if len(parts) < 2 {
		return Version{}, fmt.Errorf("versão do Oracle não reconhecida: %q", raw)
	}
	maj, err1 := strconv.Atoi(parts[0])
	min, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil {
		return Version{}, fmt.Errorf("versão do Oracle não reconhecida: %q", raw)
	}
	return Version{Major: maj, Minor: min, Raw: strings.TrimSpace(raw)}, nil
}

// ReleaseName devolve o nome comercial: "Oracle 19c", "Oracle 21c", "Oracle 26ai".
func ReleaseName(v Version) string {
	switch {
	case v.Major == 23 && v.Minor >= Min23Minor:
		return "Oracle 26ai"
	case v.Major == 23:
		return "Oracle 23ai"
	case v.Major >= 18 && v.Major <= 21:
		return fmt.Sprintf("Oracle %dc", v.Major)
	case v.Major > 23:
		return fmt.Sprintf("Oracle %d", v.Major)
	}
	return fmt.Sprintf("Oracle %d", v.Major)
}

// MajorForRelease traduz a versão comercial pedida no "db grants" (19, 21 ou 26) para a interna.
func MajorForRelease(release int) (int, bool) {
	switch release {
	case 19, 21:
		return release, true
	case 26:
		return 23, true
	}
	return 0, false
}

// Views do dicionário que o coletor lê (as mesmas dos scripts de GRANT, TestGrantScriptsMatchRequired).
var requiredViews = []struct{ View, Why string }{
	{"V_$INSTANCE", "versão, edição e RAC"},
	{"V_$DATABASE", "papel, modo de abertura e CDB"},
	{"V_$PARAMETER", "limites de sessões e processos e cluster_database"},
	{"V_$CONTAINERS", "CDB$ROOT e PDBs (rótulo database)"},
	{"V_$SESSION", "amostragem de sessões ativas"},
	{"V_$LOCK", "sessões esperando lock"},
	{"V_$SYSTEM_EVENT", "tempo de espera por classe"},
	{"V_$SYSSTAT", "acerto de cache, CPU e deadlocks"},
	{"V_$CON_SYSSTAT", "transações e E/S por contêiner"},
	{"V_$OSSTAT", "número de CPUs"},
	{"V_$SQLSTATS", "duração, CPU e leituras por SQL_ID (sem o texto)"},
	{"V_$DATAFILE", "tamanho dos arquivos de dados"},
	{"V_$TEMPFILE", "tamanho dos arquivos temporários"},
	{"CDB_TABLESPACE_USAGE_METRICS", "uso das tablespaces"},
	{"CDB_TABLESPACES", "tamanho do bloco das tablespaces"},
}

// optionalViews: backup, banco de reserva e rotinas (T-171). Vão nos mesmos scripts de GRANT, mas um banco já
// cadastrado sem elas continua coletando o resto; só os coletores opcionais ficam desligados.
var optionalViews = []struct{ View, Why string }{
	{"V_$RMAN_BACKUP_JOB_DETAILS", "backups do RMAN: tipo, início, fim e resultado"},
	{"V_$BACKUP_SET_DETAILS", "nível do incremental e cópia dos arquivos de log"},
	{"V_$ARCHIVE_DEST", "bancos de reserva (standby) que este banco alimenta"},
	{"V_$ARCHIVE_DEST_STATUS", "tipo do standby e modo de aplicação"},
	{"V_$ARCHIVED_LOG", "último log recebido e aplicado no standby"},
	{"V_$DATAGUARD_STATS", "defasagem, lida do próprio standby"},
	{"V_$DATAFILE_HEADER", "ponto de recuperação do standby sem Data Guard"},
	{"CDB_SCHEDULER_JOBS", "rotinas do Scheduler e do DBMS_JOB"},
	{"CDB_SCHEDULER_JOB_RUN_DETAILS", "resultado das execuções das rotinas"},
}

// coreViews: sem elas nem a detecção roda.
var coreViews = []string{"V_$INSTANCE", "V_$DATABASE", "V_$PARAMETER", "V_$CONTAINERS"}

// collectorViews: o que cada coletor lê. Coletor sem a permissão fica em erro PERMISSION_DENIED
// sem rodar a consulta.
var collectorViews = map[string][]string{
	"oracle.sessions":      {"V_$SESSION"},
	"oracle.locks":         {"V_$LOCK"},
	"oracle.waits":         {"V_$SYSTEM_EVENT"},
	"oracle.sysstat":       {"V_$SYSSTAT", "V_$OSSTAT"},
	"oracle.con_sysstat":   {"V_$CON_SYSSTAT"},
	"oracle.database_size": {"V_$DATAFILE", "V_$TEMPFILE"},
	"oracle.tablespaces":   {"CDB_TABLESPACE_USAGE_METRICS", "CDB_TABLESPACES"},
	"oracle.statements":    {"V_$SQLSTATS"},
	"oracle.query_stats":   {"V_$SQLSTATS"},
	CollectorRMAN:          {"V_$RMAN_BACKUP_JOB_DETAILS", "V_$BACKUP_SET_DETAILS", "V_$ARCHIVE_DEST"},
	CollectorStandby:       {"V_$ARCHIVE_DEST", "V_$ARCHIVE_DEST_STATUS", "V_$ARCHIVED_LOG"},
	collectorStandbyLocal:  {"V_$DATAGUARD_STATS", "V_$DATAFILE_HEADER", "V_$DATAFILE"},
	CollectorRoutines:      {"CDB_SCHEDULER_JOBS", "CDB_SCHEDULER_JOB_RUN_DETAILS"},
}

// Capabilities é o que o agente sabe da instância e do usuário de monitoramento.
type Capabilities struct {
	Version       Version
	Edition       string
	DBName        string
	CDB           bool
	ConName       string // contêiner da conexão (CDB$ROOT, uma PDB ou o nome do banco não-CDB)
	Login         string
	Role          string // PRIMARY, PHYSICAL STANDBY…
	OpenMode      string
	RAC           bool
	SessionsMax   int
	ProcessesMax  int
	PDBsVisible   int
	Databases     []string        // rótulos database: contêineres coletados ou o banco não-CDB
	Granted       map[string]bool // views SYS legíveis
	AnyDictionary bool            // SELECT ANY DICTIONARY
	CatalogRole   bool            // SELECT_CATALOG_ROLE
	DBARole       bool
}

func (c Capabilities) canRead(view string) bool {
	return c.AnyDictionary || c.CatalogRole || c.DBARole || c.Granted[view]
}

// Problem é um motivo para não coletar.
type Problem struct {
	Code    string
	Message string
}

// Códigos de recusa da instância.
const (
	CodeUnsupportedVersion = "UNSUPPORTED_VERSION"
	CodeUnsupportedRAC     = "UNSUPPORTED_RAC"
)

// Check devolve os motivos para não coletar: permissões mínimas, versão fora de D-17 ou RAC.
func (c Capabilities) Check() []Problem {
	var missing []string
	for _, v := range coreViews {
		if !c.canRead(v) {
			missing = append(missing, "SYS."+v)
		}
	}
	if len(missing) > 0 {
		return []Problem{{Code: CodePermissionDenied, Message: "o usuário de monitoramento não lê " + strings.Join(missing, ", ") +
			"; rode o script de usuário de monitoramento (advisor-agent db grants -engine oracle)"}}
	}
	v := c.Version
	switch {
	case v.Major < MinSupportedMajor || v.Major == 20 || v.Major == 22:
		return []Problem{{Code: CodeUnsupportedVersion, Message: fmt.Sprintf(
			"%s (%s) não é suportado: use 19c, 21c ou 26ai (versões com suporte da Oracle)", ReleaseName(v), v.Raw)}}
	case v.Major == 23 && v.Minor < Min23Minor:
		return []Problem{{Code: CodeUnsupportedVersion, Message: fmt.Sprintf(
			"Oracle 23ai (%s) saiu do suporte: aplique o Release Update 23.26 (Oracle 26ai)", v.Raw)}}
	}
	if c.RAC {
		return []Problem{{Code: CodeUnsupportedRAC, Message: "Oracle RAC ainda não é suportado (política pendente, P-12): " +
			"o agente coleta só instância única; conecte-se a um banco sem cluster_database"}}
	}
	return nil
}

// Warnings são avisos que não impedem a coleta.
func (c Capabilities) Warnings() []string {
	var w []string
	if c.Version.Major > MaxTestedMajor {
		w = append(w, fmt.Sprintf("%s é mais novo que a última versão testada (26ai); a coleta segue, mas avise o suporte se algo faltar", ReleaseName(c.Version)))
	}
	if c.DBARole || c.AnyDictionary || c.CatalogRole {
		w = append(w, "o usuário de monitoramento tem DBA, SELECT ANY DICTIONARY ou SELECT_CATALOG_ROLE; use um usuário dedicado só com o script de usuário de monitoramento")
	}
	if c.CDB && c.ConName == "CDB$ROOT" && c.PDBsVisible == 0 {
		w = append(w, "conectado no CDB$ROOT sem enxergar nenhuma PDB: falta CONTAINER_DATA=ALL ao usuário (o script de usuário de monitoramento faz isso) ou não há PDB aberta; só o root é coletado")
	}
	if c.CDB && c.ConName != "CDB$ROOT" {
		w = append(w, "conectado numa PDB ("+c.ConName+"): só ela é coletada; para todas as PDBs, conecte-se no CDB$ROOT com o usuário comum (C##)")
	}
	if c.Role != "" && c.Role != "PRIMARY" {
		w = append(w, "o banco é "+strings.ToLower(c.Role)+": os contadores refletem só o que roda nele")
	}
	return w
}

// Permission é uma permissão exigida pelo coletor.
type Permission struct {
	Name      string
	View      string
	Satisfied bool
	Why       string
	Optional  bool // sem ela, só os coletores de continuity.go ficam desligados
}

// RequiredPermissions lista o que o usuário precisa: SELECT em cada view do dicionário.
func (c Capabilities) RequiredPermissions() []Permission {
	out := make([]Permission, 0, len(requiredViews)+len(optionalViews))
	for _, r := range requiredViews {
		out = append(out, Permission{Name: "SELECT ON SYS." + r.View, View: r.View, Satisfied: c.canRead(r.View), Why: r.Why})
	}
	for _, r := range optionalViews {
		out = append(out, Permission{Name: "SELECT ON SYS." + r.View, View: r.View, Satisfied: c.canRead(r.View), Why: r.Why, Optional: true})
	}
	return out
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

// missingFor devolve as views que o coletor lê e o usuário não.
func (c Capabilities) missingFor(collector string) []string {
	var out []string
	for _, v := range collectorViews[collector] {
		if !c.canRead(v) {
			out = append(out, "SYS."+v)
		}
	}
	return out
}

// GrantStatements monta os comandos exatos (rodar como SYSDBA; em CDB, no CDB$ROOT).
func GrantStatements(login string, missing []Permission, cdb bool) []string {
	scope := ""
	if cdb {
		scope = " CONTAINER=ALL"
	}
	var out []string
	for _, p := range missing {
		out = append(out, "GRANT SELECT ON SYS."+p.View+" TO "+QuoteIdent(login)+scope+";")
	}
	return out
}

// QuoteIdent coloca um identificador entre aspas duplas.
func QuoteIdent(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

// Querier executa uma consulta.
type Querier interface {
	Query(ctx context.Context, query string) ([]Row, error)
}

// Detect lê as permissões do usuário e, se der, versão, CDB/PDB, RAC e contêineres.
func Detect(ctx context.Context, q Querier, s map[string]Script) (Capabilities, error) {
	c := Capabilities{Granted: map[string]bool{}}
	rows, err := run(ctx, q, s, "oracle.permissions")
	if err != nil {
		return c, err
	}
	for _, r := range rows {
		switch name := strings.ToUpper(str(r["object_name"])); name {
		case "SELECT ANY DICTIONARY":
			c.AnyDictionary = true
		case "SELECT_CATALOG_ROLE":
			c.CatalogRole = true
		case "DBA":
			c.DBARole = true
		default:
			c.Granted[name] = true
		}
	}
	if len(c.Check()) > 0 && c.Check()[0].Code == CodePermissionDenied {
		return c, nil
	}
	rows, err = run(ctx, q, s, "oracle.instance")
	if err != nil {
		return c, err
	}
	if len(rows) != 1 {
		return c, fmt.Errorf("oracle.instance: esperada 1 linha, vieram %d", len(rows))
	}
	r := rows[0]
	if c.Version, err = ParseVersion(str(r["version_full"])); err != nil {
		return c, err
	}
	c.Edition = str(r["edition"])
	c.DBName = str(r["db_name"])
	c.CDB = strings.EqualFold(str(r["cdb"]), "YES")
	c.ConName = str(r["con_name"])
	c.Login = str(r["login"])
	c.Role = str(r["database_role"])
	c.OpenMode = str(r["open_mode"])
	c.RAC = strings.EqualFold(str(r["cluster_database"]), "TRUE") || strings.EqualFold(str(r["parallel"]), "YES")
	if v, ok := num(r["sessions_max"]); ok {
		c.SessionsMax = int(v)
	}
	if v, ok := num(r["processes_max"]); ok {
		c.ProcessesMax = int(v)
	}
	if v, ok := num(r["pdbs_visible"]); ok {
		c.PDBsVisible = int(v)
	}
	rows, err = run(ctx, q, s, "oracle.containers")
	if err != nil {
		return c, err
	}
	for _, r := range rows {
		if n := str(r["database"]); n != "" {
			c.Databases = append(c.Databases, n)
		}
	}
	return c, nil
}

// run executa o script do coletor.
func run(ctx context.Context, q Querier, s map[string]Script, collector string) ([]Row, error) {
	sc, ok := s[collector]
	if !ok {
		return nil, fmt.Errorf("script do coletor %s não encontrado", collector)
	}
	rows, err := q.Query(ctx, sc.Text)
	if err != nil {
		return nil, &CollectError{Collector: collector, Err: err}
	}
	return rows, nil
}
