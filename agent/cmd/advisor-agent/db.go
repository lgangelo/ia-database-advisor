package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"
	"time"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/config"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/service"
)

// Códigos de saída do subcomando db.
const (
	exitOK         = 0
	exitFailure    = 1 // conexão ou coleta falhou
	exitUsage      = 2 // uso ou configuração inválidos
	exitPermission = 3 // falta permissão, ou versão/edição não suportada
)

const dbUsage = `Uso: advisor-agent db <comando> [opções]

Comandos:
  setup    liga um banco num comando só: cria o usuário só de leitura, gera a senha, testa e cadastra
  add      cadastra um banco: testa conexão, permissões e uma coleta real; só grava se tudo passar
  test     testa de novo um banco cadastrado
  list     lista os bancos cadastrados (sem senha)
  remove   remove um banco cadastrado
  grants   mostra o script do usuário de monitoramento de uma versão
  query-text  liga, desliga ou mostra o envio do texto das consultas (desligado por padrão)

Exemplos:
  sudo /opt/advisor-agent/bin/advisor-agent db setup -engine postgresql -instance-ref <uuid do app> -name ERP
  advisor-agent db setup -engine sqlserver -instance-ref <uuid do app> -name ERP
  advisor-agent db setup -engine oracle -instance-ref <uuid do app> -name ERP
  advisor-agent db add -instance-ref <uuid do app> -name ERP -host sql01 -user advisor_monitor
  advisor-agent db add -engine postgresql -instance-ref <uuid> -host pg01 -database app -user advisor_monitor
  advisor-agent db add -engine oracle -instance-ref <uuid> -host ora01 -service ORCLCDB -user C##ADVISOR_MONITOR
  advisor-agent db add -instance-ref <uuid> -name ERP -host sql01 -auth windows   (só no Windows: sem senha)

A senha é pedida sem eco no terminal (ou lida da entrada padrão com -password-stdin) e fica
só nesta máquina: DPAPI no Windows, AES-256-GCM com chave local 0600 no Linux. Nunca vai para a plataforma.
`

// stdinFile e connect são trocados nos testes.
var (
	stdinFile *os.File = os.Stdin
	connect            = func(t sqlserver.Target) (sqlserver.Querier, func() error, error) {
		db, err := sqlserver.Open(t)
		if err != nil {
			return nil, nil, err
		}
		return db, db.Close, nil
	}
	connectPG = func(t postgresql.Target) (postgresql.Querier, func() error, error) {
		db, err := postgresql.Open(t)
		if err != nil {
			return nil, nil, err
		}
		return db, db.Close, nil
	}
	connectOra = func(t oracle.Target) (oracle.Querier, func() error, error) {
		db, err := oracle.Open(t)
		if err != nil {
			return nil, nil, err
		}
		return db, db.Close, nil
	}
)

func runDB(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, dbUsage)
		return exitUsage
	}
	switch args[0] {
	case "setup":
		return dbSetup(args[1:], stdout, stderr)
	case "add":
		return dbAdd(args[1:], stdout, stderr)
	case "test":
		return dbTest(args[1:], stdout, stderr)
	case "list":
		return dbList(args[1:], stdout, stderr)
	case "remove":
		return dbRemove(args[1:], stdout, stderr)
	case "grants":
		return dbGrants(args[1:], stdout, stderr)
	case "query-text":
		return dbQueryText(args[1:], stdout, stderr)
	case "-h", "-help", "--help", "help":
		fmt.Fprint(stdout, dbUsage)
		return exitOK
	}
	fmt.Fprintf(stderr, "comando desconhecido: db %s\n\n%s", args[0], dbUsage)
	return exitUsage
}

func newFlags(name string, stderr io.Writer) (*flag.FlagSet, *string) {
	fs := flag.NewFlagSet("advisor-agent db "+name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfg := fs.String("config", config.DefaultPath(), "arquivo de configuração JSON")
	return fs, cfg
}

func openStore(cfgPath string, stderr io.Writer) (*credentials.Store, bool) {
	cfg, err := config.Load(cfgPath, os.Getenv)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, false
	}
	return credentials.Open(cfg.DataDir), true
}

func dbAdd(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("add", stderr)
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado na plataforma (obrigatório)")
	name := fs.String("name", "", "nome para exibição (padrão: o servidor)")
	engine := fs.String("engine", "sqlserver", "engine do banco: sqlserver, postgresql ou oracle")
	host := fs.String("host", "", "servidor (nome ou IP)")
	port := fs.Int("port", 0, "porta TCP (padrão 1433 no SQL Server, 5432 no PostgreSQL, 1521 no Oracle)")
	instance := fs.String("instance", "", "SQL Server: instância nomeada (opcional)")
	database := fs.String("database", "", "PostgreSQL: banco da conexão (padrão postgres)")
	sslmode := fs.String("sslmode", "", "PostgreSQL: disable, allow, prefer (padrão), require, verify-ca ou verify-full")
	service := fs.String("service", "", "Oracle: service name (ex.: ORCLCDB para o CDB$ROOT, ou o de uma PDB)")
	tlsMode := fs.String("tls", "", "Oracle: disable (padrão), require (sem conferir o certificado; só teste) ou verify-full")
	user := fs.String("user", "", "login de monitoramento")
	auth := fs.String("auth", "sql", "SQL Server: sql (login e senha) ou windows (autenticação integrada, só no Windows)")
	pwStdin := fs.Bool("password-stdin", false, "ler a senha da primeira linha da entrada padrão")
	encrypt := fs.String("encrypt", "", "SQL Server: criptografia true (padrão), strict ou false")
	trust := fs.Bool("trust-server-certificate", false, "SQL Server: aceitar certificado não verificável (só para teste)")
	interval := fs.Duration("interval", time.Minute, "intervalo de coleta (15s a 1h)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	if *name == "" {
		*name = *host
	}
	e := credentials.Entry{InstanceRef: strings.TrimSpace(*ref), Name: *name, Engine: *engine, Host: *host, Port: *port}
	e.User = *user
	switch *auth {
	case "sql":
	case credentials.AuthWindows:
		switch {
		case *engine != "sqlserver":
			fmt.Fprintln(stderr, "-auth windows só existe para SQL Server")
			return exitUsage
		case runtime.GOOS != "windows":
			fmt.Fprintln(stderr, sqlserver.ErrIntegratedNotWindows)
			return exitUsage
		case *user != "" || *pwStdin:
			fmt.Fprintln(stderr, "com -auth windows não use -user nem -password-stdin: a conexão usa a conta do Windows")
			return exitUsage
		}
		e.Auth = credentials.AuthWindows
	default:
		fmt.Fprintf(stderr, "-auth %q inválido (use sql ou windows)\n", *auth)
		return exitUsage
	}
	switch *engine {
	case "sqlserver":
		if *database != "" || *sslmode != "" || *service != "" || *tlsMode != "" {
			fmt.Fprintln(stderr, "-database e -sslmode são só do PostgreSQL; -service e -tls, só do Oracle")
			return exitUsage
		}
		if *encrypt == "" {
			*encrypt = sqlserver.EncryptTrue
		}
		e.Instance, e.Encrypt, e.TrustServerCertificate = *instance, *encrypt, *trust
	case "postgresql":
		if *instance != "" || *encrypt != "" || *trust || *service != "" || *tlsMode != "" {
			fmt.Fprintln(stderr, "-instance, -encrypt e -trust-server-certificate são só do SQL Server (no PostgreSQL use -sslmode); -service e -tls, só do Oracle")
			return exitUsage
		}
		e.Database, e.SSLMode = *database, *sslmode
	case "oracle":
		if *instance != "" || *encrypt != "" || *trust || *database != "" || *sslmode != "" {
			fmt.Fprintln(stderr, "no Oracle use -service e -tls (-instance, -encrypt, -trust-server-certificate, -database e -sslmode são de outras engines)")
			return exitUsage
		}
		e.Service, e.SSLMode = *service, *tlsMode
	}
	e.IntervalSeconds = int(interval.Seconds())
	e.AddedAt = time.Now().UTC().Truncate(time.Second)

	if e.Auth != credentials.AuthWindows {
		// Confere os campos antes de pedir a senha (a senha provisória só serve para a validação).
		e.Password = logging.NewSecret("-")
		if err := e.Validate(); err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
		if err := validateTarget(e); err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
		pw, err := readPassword(*pwStdin, *user, stderr)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
		e.Password = logging.NewSecret(pw)
	}
	if err := e.Validate(); err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	if err := validateTarget(e); err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	if e.Auth == credentials.AuthWindows {
		fmt.Fprintln(stdout, "Autenticação integrada do Windows: este teste usa a SUA conta do Windows.")
	}
	code := check(e, stdout)
	if e.Auth == credentials.AuthWindows {
		windowsAuthNote(e, stdout)
	}
	if code != exitOK {
		fmt.Fprintln(stdout, "\nNada foi gravado. Corrija o que foi apontado e rode o comando de novo.")
		return code
	}
	if err := store.Put(e); err != nil {
		fmt.Fprintln(stderr, "falha ao gravar a credencial:", err)
		return exitFailure
	}
	fmt.Fprintf(stdout, "\nBanco %q cadastrado (%s). Reinicie o serviço do agente para começar a coletar.\n", e.Name, store.Path())
	return exitOK
}

func dbTest(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("test", stderr)
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	e, found, err := store.Get(*ref)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if !found {
		fmt.Fprintf(stderr, "banco %q não cadastrado (veja advisor-agent db list)\n", *ref)
		return exitUsage
	}
	return check(e, stdout)
}

func dbList(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("list", stderr)
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	all, err := store.List()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if len(all) == 0 {
		fmt.Fprintln(stdout, "Nenhum banco cadastrado.")
		return exitOK
	}
	for _, e := range all {
		where := e.Host
		if e.Instance != "" {
			where += `\` + e.Instance
		}
		if e.Port != 0 {
			where += fmt.Sprintf(",%d", e.Port)
		}
		if e.Engine == "postgresql" {
			where = fmt.Sprintf("%s:%d/%s", e.Host, cmpOr(e.Port, 5432), cmpOr(e.Database, "postgres"))
		}
		if e.Engine == "oracle" {
			where = fmt.Sprintf("%s:%d/%s", e.Host, cmpOr(e.Port, oracle.DefaultPort), e.Service)
		}
		login := "login " + e.User
		if e.Auth == credentials.AuthWindows {
			login = "autenticação do Windows"
		}
		fmt.Fprintf(stdout, "%s  %-20s  %-9s  %s  %s  a cada %s\n", e.InstanceRef, e.Name, e.Engine, where, login, e.Interval())
	}
	return exitOK
}

func dbRemove(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("remove", stderr)
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	removed, err := store.Remove(*ref)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if !removed {
		fmt.Fprintf(stderr, "banco %q não cadastrado\n", *ref)
		return exitUsage
	}
	// A autorização do texto das consultas (D-25) é do cadastro: sai junto.
	if err := disableQueryText(store, *ref); err != nil {
		fmt.Fprintln(stderr, "aviso: a autorização do texto das consultas não foi apagada:", err)
	}
	fmt.Fprintln(stdout, "Banco removido. Reinicie o serviço do agente para parar a coleta.")
	return exitOK
}

func dbGrants(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("advisor-agent db grants", flag.ContinueOnError)
	fs.SetOutput(stderr)
	engine := fs.String("engine", "sqlserver", "sqlserver, postgresql ou oracle")
	version := fs.Int("version", 0, "SQL Server: 2017, 2019, 2022 ou 2025 (padrão 2022); PostgreSQL: 15 a 19 (padrão 17); Oracle: 19, 21 ou 26 (padrão 19)")
	out := fs.String("out", "", "grava o script neste arquivo, byte a byte (no Windows, o > do PowerShell 5.1 gravaria UTF-16, que o psql e o sqlplus não leem)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	var text string
	switch *engine {
	case "sqlserver":
		majors := map[int]int{2017: 14, 2019: 15, 2022: 16, 2025: 17}
		major, ok := majors[cmpOr(*version, 2022)]
		if !ok {
			fmt.Fprintln(stderr, "versão não suportada; use 2017, 2019, 2022 ou 2025")
			return exitUsage
		}
		s, err := sqlserver.GrantScriptFor(major)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailure
		}
		text = s.Text
	case "postgresql":
		v := cmpOr(*version, 17)
		if v < postgresql.MinSupportedMajor {
			fmt.Fprintf(stderr, "PostgreSQL %d não é suportado; use %d a %d\n", v, postgresql.MinSupportedMajor, postgresql.MaxTestedMajor)
			return exitUsage
		}
		s, err := postgresql.GrantScriptFor(v)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailure
		}
		text = s.Text
	case "oracle":
		major, ok := oracle.MajorForRelease(cmpOr(*version, 19))
		if !ok {
			fmt.Fprintln(stderr, "versão não suportada; use 19 (19c), 21 (21c) ou 26 (26ai)")
			return exitUsage
		}
		s, err := oracle.GrantScriptFor(major)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailure
		}
		text = s.Text
	default:
		fmt.Fprintln(stderr, "engine desconhecida; use sqlserver, postgresql ou oracle")
		return exitUsage
	}
	if *out != "" {
		if err := os.WriteFile(*out, []byte(text), 0o644); err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailure
		}
		fmt.Fprintf(stdout, "script gravado em %s\n", *out)
		return exitOK
	}
	fmt.Fprint(stdout, text)
	return exitOK
}

// cmpOr devolve v, ou def quando v é o valor zero.
func cmpOr[T comparable](v, def T) T {
	var zero T
	if v == zero {
		return def
	}
	return v
}

func readPassword(fromStdin bool, user string, stderr io.Writer) (string, error) {
	if fromStdin {
		return readLine(stdinFile)
	}
	fmt.Fprintf(stderr, "Senha do login %s: ", user)
	pw, isTerm, err := readHidden(stdinFile)
	fmt.Fprintln(stderr)
	if !isTerm {
		return "", errors.New("sem terminal para digitar a senha: use -password-stdin")
	}
	return pw, err
}

// readLine lê até o fim da linha, byte a byte (não consome além da senha).
func readLine(r io.Reader) (string, error) {
	var b []byte
	buf := make([]byte, 1)
	for {
		n, err := r.Read(buf)
		if n == 1 {
			if buf[0] == '\n' {
				break
			}
			b = append(b, buf[0])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
	}
	return strings.TrimRight(string(b), "\r"), nil
}

// validateTarget confere os parâmetros de conexão da engine.
func validateTarget(e credentials.Entry) error {
	switch e.Engine {
	case "postgresql":
		return pgTargetOf(e).Validate()
	case "oracle":
		return oraTargetOf(e).Validate()
	}
	return targetOf(e).Validate()
}

func oraTargetOf(e credentials.Entry) oracle.Target {
	return oracle.Target{Host: e.Host, Port: e.Port, Service: e.Service, User: e.User, Password: e.Password, TLS: e.SSLMode}
}

func pgTargetOf(e credentials.Entry) postgresql.Target {
	return postgresql.Target{Host: e.Host, Port: e.Port, Database: e.Database, User: e.User, Password: e.Password, SSLMode: e.SSLMode}
}

func targetOf(e credentials.Entry) sqlserver.Target {
	t := sqlserver.Target{Host: e.Host, Port: e.Port, Instance: e.Instance, User: e.User, Password: e.Password,
		Integrated: e.Auth == credentials.AuthWindows}
	t.Encrypt, t.TrustServerCertificate = e.Encrypt, e.TrustServerCertificate
	return t
}

// check testa conexão, versão, permissões e uma coleta real, imprimindo o relatório.
func check(e credentials.Entry, w io.Writer) int {
	switch e.Engine {
	case "postgresql":
		return checkPostgreSQL(e, w)
	case "oracle":
		return checkOracle(e, w)
	}
	return checkSQLServer(e, w)
}

func checkSQLServer(e credentials.Entry, w io.Writer) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	q, closeFn, err := connect(targetOf(e))
	if err != nil {
		fmt.Fprintln(w, "Conexão: parâmetros inválidos —", err)
		return exitUsage
	}
	defer closeFn()

	scripts, err := sqlserver.LoadScripts()
	if err != nil {
		fmt.Fprintln(w, "scripts de coleta inválidos:", err)
		return exitFailure
	}
	caps, err := sqlserver.Detect(ctx, q, scripts)
	if err != nil {
		code, msg := sqlserver.Classify(err)
		fmt.Fprintf(w, "Conexão: FALHOU — %s [%s]\n  detalhe: %v\n", msg, code, err)
		if code == sqlserver.CodePermissionDenied {
			return exitPermission
		}
		return exitFailure
	}
	fmt.Fprintf(w, "Conexão: ok — %s %s (%s %s), %s, login %s\n", sqlserver.ProductName(caps.Version.Major),
		caps.Version.Raw, caps.ProductLevel, caps.UpdateLevel, caps.Edition, caps.Login)
	if problems := caps.Check(); len(problems) > 0 {
		for _, p := range problems {
			fmt.Fprintf(w, "Não suportado: %s [%s]\n", p.Message, p.Code)
		}
		return exitPermission
	}
	qs := caps.QueryStoreDatabases()
	names := make([]string, 0, len(qs))
	for _, d := range qs {
		names = append(names, d.Name)
	}
	fmt.Fprintf(w, "Bancos online: %d; Query Store ligado (pelo cliente) em %d", len(caps.OnlineDatabases()), len(qs))
	if len(names) > 0 {
		fmt.Fprintf(w, ": %s", strings.Join(names, ", "))
	}
	fmt.Fprintln(w)
	for _, warn := range caps.Warnings() {
		fmt.Fprintln(w, "Aviso:", warn)
	}

	missing := caps.MissingPermissions()
	fmt.Fprintln(w, "Permissões:")
	miss := map[string]bool{}
	for _, p := range missing {
		miss[p.Name] = true
	}
	for _, p := range sqlserver.RequiredPermissions(caps.Version.Major) {
		mark := "ok      "
		if miss[p.Name] {
			mark = "FALTANDO"
		}
		fmt.Fprintf(w, "  [%s] %s — %s\n", mark, p.Name, p.Why)
	}
	if len(missing) > 0 {
		fmt.Fprintln(w, "\nPeça a um sysadmin para rodar exatamente:")
		for _, g := range sqlserver.GrantStatements(caps.Login, missing) {
			fmt.Fprintln(w, "  "+g)
		}
		fmt.Fprintf(w, "(script completo desta versão: advisor-agent db grants -version %s)\n",
			strings.TrimPrefix(sqlserver.ProductName(caps.Version.Major), "SQL Server "))
		return exitPermission
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	col, err := sqlserver.New(sqlserver.Options{InstanceRef: e.InstanceRef, Querier: q, Log: log})
	if err != nil {
		fmt.Fprintln(w, err)
		return exitFailure
	}
	items := append(col.CollectFast(ctx), col.CollectSlow(ctx)...)
	fmt.Fprintln(w, "Coleta de teste:")
	byID := map[string]int{}
	for _, it := range items {
		byID[it.Collector] = len(it.Metrics)
	}
	code := exitOK
	var partial []sqlserver.Status
	for _, s := range col.Statuses() {
		switch s.State {
		case sqlserver.StateOK:
			fmt.Fprintf(w, "  [ok      ] %s — %d métrica(s)\n", s.Collector, byID[s.Collector])
		case sqlserver.StateDisabled:
			if s.ErrorCode == sqlserver.CodePermissionNotGranted {
				partial = append(partial, s)
				continue
			}
			fmt.Fprintf(w, "  [desligado] %s — %s\n", s.Collector, s.ErrorMessage)
		default:
			fmt.Fprintf(w, "  [FALHOU  ] %s — %s [%s]\n", s.Collector, s.ErrorMessage, s.ErrorCode)
			if s.ErrorCode == sqlserver.CodePermissionDenied && code == exitOK {
				code = exitPermission
			} else if code == exitOK {
				code = exitFailure
			}
		}
	}
	if len(partial) > 0 {
		fmt.Fprintln(w, "Cobertura parcial (sem dado por falta de permissão que o GRANT do agente não dá):")
		for _, s := range partial {
			fmt.Fprintf(w, "  [parcial  ] %s — %s\n", s.Collector, s.ErrorMessage)
		}
	}
	return code
}

// serviceLogin é a identidade com que o SERVIÇO do agente chega ao SQL Server na autenticação
// integrada: a conta virtual NT SERVICE\AdvisorAgent quando o banco está nesta máquina, e a conta
// da máquina (DOMÍNIO\MÁQUINA$) quando está em outra. O db add roda com a conta de quem o chama.
func serviceLogin(host string) (login string, local bool) {
	h := strings.ToLower(strings.TrimSpace(host))
	me, _ := os.Hostname()
	me = strings.ToLower(me)
	switch {
	case h == "localhost", h == "127.0.0.1", h == "::1", h == ".", h == "(local)", me != "" && (h == me || strings.HasPrefix(h, me+".")):
		return `NT SERVICE\` + service.Name, true
	}
	domain := os.Getenv("USERDOMAIN")
	if domain == "" || strings.EqualFold(domain, me) {
		domain = "<DOMÍNIO>"
	}
	name, _ := os.Hostname()
	if name == "" {
		name = "<MÁQUINA>"
	}
	return domain + `\` + strings.ToUpper(name) + "$", false
}

// windowsAuthNote explica que o serviço conecta com outra conta e como dar as permissões a ela.
func windowsAuthNote(e credentials.Entry, w io.Writer) {
	login, local := serviceLogin(e.Host)
	where := "o SQL Server está nesta máquina"
	if !local {
		where = "o SQL Server está em outra máquina (a conta da máquina do agente; exige domínio)"
	}
	fmt.Fprintf(w, "\nO serviço do agente vai conectar como %s (%s).\n", login, where)
	fmt.Fprintln(w, "Esse login precisa existir e ter as permissões do script; um sysadmin roda no SQL Server:")
	fmt.Fprintf(w, "  CREATE LOGIN %s FROM WINDOWS;\n", sqlserver.QuoteName(login))
	fmt.Fprintf(w, "  sqlcmd -S <servidor> -E -b -i <script de advisor-agent db grants> -v ADVISOR_LOGIN=\"%s\" ADVISOR_PASSWORD=\"nao-usada\"\n", login)
	fmt.Fprintln(w, "(com o login já criado, o script só aplica os GRANTs; a senha não é usada)")
}
