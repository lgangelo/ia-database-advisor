package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/user"
	"strconv"
	"strings"
	"time"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/dbsetup"
	"advisor/agent/internal/logging"
)

// SetupDefaultRole é o papel que o db setup cria. É outro nome que o do caminho manual
// (advisor_monitor) de propósito: o setup nunca troca a senha de um papel que alguém já usa,
// salvo com -reuse-role.
const SetupDefaultRole = "advisor_agent"

// Trocados nos testes.
var (
	setupGOOS = func() string { return goos }
	setupEUID = os.Geteuid
	setupDirs = dbsetup.SocketDirs
	discover  = dbsetup.Discover
	// runAsOwner roda o psql como o dono do servidor (autenticação peer pelo socket), com o
	// script pela entrada padrão. Nada de segredo vai nos argumentos.
	runAsOwner     = runAsOwnerOS
	restartAgent   = restartAgentOS
	setupLoginTest = loginTest
	ownerName      = func(uid int) string {
		if u, err := user.LookupId(strconv.Itoa(uid)); err == nil {
			return u.Username
		}
		return "uid " + strconv.Itoa(uid)
	}
)

const setupUsage = `Uso: advisor-agent db setup -engine <postgresql, sqlserver ou oracle> -instance-ref <uuid> -name "<nome>" [opções]
(no Linux, com sudo; no Windows, num PowerShell como administrador)

SQL Server e Oracle, neste servidor ou em outro:
  1. entra uma vez com um acesso de administrador, que não é gravado: no Windows, a sua conta no SQL
     Server; senão, sa ou SYS (-admin-user muda), com a senha pedida sem eco;
  2. mostra o que vai fazer e pede confirmação (-yes pula);
  3. cria o login de monitoramento com o script de GRANT da versão e uma senha aleatória;
  4. testa login, permissões e uma coleta real, grava a credencial e reinicia o agente.
Se algo falhar, o login criado é apagado.

PostgreSQL que roda NESTE servidor, no Linux:
  1. acha o servidor pelo socket local (em /var/run/postgresql, /run/postgresql ou /tmp);
  2. mostra o que vai fazer e pede confirmação (-yes pula);
  3. como o usuário de sistema dono do servidor (autenticação peer; se o PostgreSQL pedir senha até
     no acesso local, o comando pergunta a do administrador e não a grava),
     roda o script de GRANT da versão e cria o papel de monitoramento (padrão advisor_agent);
  4. gera uma senha aleatória que não aparece em tela, log nem argumentos (o servidor recebe só o
     verificador SCRAM);
  5. testa login, permissões e uma coleta real, grava a credencial cifrada e reinicia o agente.
Se algo falhar, o papel criado é apagado. Se o PostgreSQL recusar o login por senha, oferece
acrescentar uma linha no pg_hba.conf, com cópia do arquivo e outra confirmação. Não reinicia o PostgreSQL.
PostgreSQL em outro servidor, em contêiner ou na nuvem: use db grants e db add.
`

type pgProbe struct {
	versionNum int
	listen     string
	recovery   bool
	roleExists bool
	roleSuper  bool
	current    string
	isSuper    bool
}

func dbSetup(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("setup", stderr)
	fs.Usage = func() { fmt.Fprint(stderr, setupUsage); fs.PrintDefaults() }
	engine := fs.String("engine", "", "engine do banco: postgresql, sqlserver ou oracle")
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado na plataforma (obrigatório)")
	name := fs.String("name", "", "nome para exibição (padrão: a engine e o endereço)")
	port := fs.Int("port", 0, "porta do servidor (PostgreSQL: só quando há mais de um nesta máquina)")
	host := fs.String("host", "", "SQL Server e Oracle: endereço do servidor (sem ele, o comando pergunta)")
	instance := fs.String("instance", "", "SQL Server: instância nomeada")
	service := fs.String("service", "", "Oracle: service name (sem ele, o comando pergunta)")
	tlsMode := fs.String("tls", "", "Oracle: disable (padrão), require (sem conferir o certificado; só teste) ou verify-full")
	trust := fs.Bool("trust-server-certificate", false, "SQL Server: aceitar certificado não verificável")
	adminUser := fs.String("admin-user", "", "administrador usado só neste comando (padrão: SQL Server, a sua conta no Windows ou sa; Oracle, SYS; PostgreSQL, o dono do servidor)")
	adminStdin := fs.Bool("admin-password-stdin", false, "ler a senha do administrador da primeira linha da entrada padrão")
	role := fs.String("user", "", "login de monitoramento a criar (padrão "+SetupDefaultRole+"; no Oracle, C##ADVISOR_AGENT)")
	reuse := fs.Bool("reuse-role", false, "o login já existe: reaplica o script e TROCA a senha dele (quem usa a senha atual perde o acesso)")
	yes := fs.Bool("yes", false, "não pedir confirmação")
	allowHBA := fs.Bool("allow-pg-hba", false, "se o login por senha for recusado, acrescenta a linha do agente no pg_hba.conf sem perguntar (-yes sozinho não faz isso)")
	noRestart := fs.Bool("no-restart", false, "não reiniciar o serviço do agente no fim")
	interval := fs.Duration("interval", time.Minute, "intervalo de coleta (15s a 1h)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "argumento inesperado: %s\n", fs.Arg(0))
		return exitUsage
	}
	if *engine != "postgresql" && *engine != "sqlserver" && *engine != "oracle" {
		fmt.Fprint(stderr, "informe -engine postgresql, sqlserver ou oracle\n\n"+setupUsage)
		return exitUsage
	}
	if wrong := misplacedSetupFlag(fs, *engine); wrong != "" {
		fmt.Fprintf(stderr, "-%s não vale para %s\n", wrong, *engine)
		return exitUsage
	}
	if *engine != "postgresql" {
		if *engine == "sqlserver" && *role != "" && !dbsetup.ValidRole(*role) {
			fmt.Fprintln(stderr, "-user inválido: use minúsculas, números e _ (até 63 caracteres), começando por letra ou _")
			return exitUsage
		}
		e := credentials.Entry{InstanceRef: strings.TrimSpace(*ref), Name: *name, Engine: *engine, Host: "-", User: "-",
			IntervalSeconds: int(interval.Seconds()), Password: logging.NewSecret("-")}
		if err := e.Validate(); err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
		e.Password = logging.Secret{}
		return dbSetupNetwork(setupOptions{engine: *engine, host: *host, port: *port, instance: *instance, service: *service, tls: *tlsMode,
			user: *role, adminUser: *adminUser, adminStdin: *adminStdin, trust: *trust, reuse: *reuse, yes: *yes, noRestart: *noRestart},
			e, *cfgPath, stdout, stderr)
	}
	if *role == "" {
		*role = SetupDefaultRole
	}
	switch {
	case setupGOOS() != "linux":
		fmt.Fprintln(stderr, "db setup do PostgreSQL é só para Linux por enquanto; use db grants e db add")
		return exitUsage
	case !dbsetup.ValidRole(*role) || (*adminUser != "" && !dbsetup.ValidRole(*adminUser)):
		fmt.Fprintln(stderr, "-user inválido (ou -admin-user): use minúsculas, números e _ (até 63 caracteres), começando por letra ou _")
		return exitUsage
	}
	e := credentials.Entry{InstanceRef: strings.TrimSpace(*ref), Name: *name, Engine: "postgresql", Host: "127.0.0.1",
		Database: "postgres", User: *role, IntervalSeconds: int(interval.Seconds()), Password: logging.NewSecret("-")}
	if err := e.Validate(); err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	if setupEUID() != 0 {
		fmt.Fprintln(stderr, "rode com sudo: o comando precisa agir como o usuário de sistema do PostgreSQL só durante o cadastro (o serviço do agente continua sem privilégio)")
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}

	// 1) Servidor local.
	srv, code := pickServer(discover(setupDirs), *port, setupDirs, stderr)
	if code != exitOK {
		return code
	}
	if srv.OwnerUID == 0 {
		// O PostgreSQL recusa rodar como root: esse socket é de outra coisa, e o psql rodaria como root.
		fmt.Fprintf(stderr, "o socket da porta %d é do root, e o PostgreSQL nunca roda como root: use o caminho manual (db grants e db add)\n", srv.Port)
		return exitUsage
	}
	owner := ownerName(srv.OwnerUID)
	srv.AdminUser = *adminUser
	how := "autenticação peer; nenhuma senha administrativa é pedida nem guardada"
	probeOnce := func() (pgProbe, error) {
		probeCtx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		return probe(probeCtx, srv, *role)
	}
	p, err := probeOnce()
	if err != nil && strings.Contains(err.Error(), "no password supplied") {
		// pg_hba.conf com senha também no socket: só um superusuário com senha resolve.
		srv.AdminUser = cmpOr(*adminUser, "postgres")
		fmt.Fprintf(stderr, "Este PostgreSQL pede senha até no acesso local. Digite a do administrador %s: ela só é usada agora e não é gravada.\n", srv.AdminUser)
		if srv.AdminPassword, err = adminPassword(setupOptions{adminStdin: *adminStdin}, srv.AdminUser, stderr); err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
		how = "com a senha de " + srv.AdminUser + ", que não é gravada"
		p, err = probeOnce()
	}
	if err != nil {
		fmt.Fprintf(stderr, "não consegui entrar no PostgreSQL da porta %d como %s pelo socket: %v\n"+
			"Confira a senha, escolha outro superusuário com -admin-user ou use o caminho manual (db grants e db add).\n", srv.Port, cmpOr(srv.AdminUser, owner), err)
		return exitFailure
	}
	major := p.versionNum / 10000
	switch {
	case !p.isSuper:
		fmt.Fprintf(stderr, "o usuário de sistema %s entrou como %s, que não é superusuário: use o caminho manual (db grants e db add)\n", owner, p.current)
		return exitPermission
	case p.recovery:
		fmt.Fprintln(stderr, "este servidor é uma réplica (em recuperação): o papel não pode ser criado aqui.\n"+
			"Rode o db setup (ou o script de db grants) no primário; o papel chega à réplica pela replicação, e aqui use db add.")
		return exitUsage
	case major < postgresql.MinSupportedMajor:
		fmt.Fprintf(stderr, "PostgreSQL %d não é suportado (use %d ou mais novo)\n", major, postgresql.MinSupportedMajor)
		return exitPermission
	case p.roleExists && p.roleSuper:
		fmt.Fprintf(stderr, "o papel %s já existe e é superusuário: escolha outro com -user\n", *role)
		return exitUsage
	case p.roleExists && !*reuse:
		fmt.Fprintf(stderr, "o papel %s já existe neste PostgreSQL e o db setup não troca a senha de um papel em uso.\n"+
			"Escolha outro nome (ex.: -user %s_2) ou, se ninguém mais usa esse papel, repita com -reuse-role.\n", *role, *role)
		return exitUsage
	}
	script, err := postgresql.GrantScriptFor(min(major, postgresql.MaxTestedMajor))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if e.Name == "" {
		e.Name = fmt.Sprintf("PostgreSQL %d", srv.Port)
	}
	e.Port = srv.Port

	// 2) Plano e confirmação.
	action := "criar o papel " + *role
	if p.roleExists {
		action = "reaplicar o script no papel existente " + *role + " e TROCAR a senha dele (quem usa a senha atual perde o acesso)"
	}
	fmt.Fprintf(stdout, `O que este comando vai fazer:
  1. No PostgreSQL %d da porta %d (socket em %s), como o usuário de sistema %s
     (%s): %s,
     só com pg_monitor e CONNECT no banco postgres (script %s, o mesmo de db grants).
  2. Gerar uma senha aleatória de 256 bits, que não aparece na tela, no log nem em argumentos de
     processo; o PostgreSQL recebe só o verificador SCRAM.
  3. Testar o login por senha em 127.0.0.1:%d, as permissões e uma coleta real. Se falhar, %s.
  4. Gravar a credencial cifrada neste servidor (nada vai para a plataforma)%s.
Só mexe no pg_hba.conf se o login por senha for recusado, e com outra confirmação. Não reinicia o PostgreSQL.
`, major, srv.Port, srv.SocketDir, owner, how, action, script.File, srv.Port,
		map[bool]string{true: "a senha nova continua valendo (a antiga não volta)", false: "o papel criado é apagado"}[p.roleExists],
		map[bool]string{true: "", false: " e reiniciar o serviço advisor-agent"}[*noRestart])
	if !*yes && !confirm(stdout, "Continuar? [s/N] ") {
		fmt.Fprintln(stdout, "Nada foi feito.")
		return exitFailure
	}

	// 3) Senha e GRANT. O prazo só começa depois da confirmação.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	pw, err := dbsetup.NewPassword()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	verifier, err := dbsetup.NewSCRAMVerifier(pw)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	in := fmt.Sprintf("\\set ADVISOR_LOGIN '%s'\n\\set ADVISOR_DATABASE 'postgres'\n\\set ADVISOR_PASSWORD '%s'\n%s", *role, verifier, script.Text)
	out, err := runAsOwner(ctx, srv, in)
	out = dbsetup.RedactVerifier(out)
	created := !p.roleExists
	var hba *hbaChange
	undo := func(reason string) {
		fmt.Fprintln(stdout, reason)
		if hba != nil {
			hba.undo(stdout)
		}
		if !created {
			return
		}
		u := fmt.Sprintf("\\set ADVISOR_LOGIN '%s'\nDROP OWNED BY :\"ADVISOR_LOGIN\";\nDROP ROLE :\"ADVISOR_LOGIN\";\n", *role)
		undoCtx, undoCancel := context.WithTimeout(context.Background(), time.Minute)
		defer undoCancel()
		if o, err := runAsOwner(undoCtx, srv, u); err != nil {
			fmt.Fprintf(stdout, "ATENÇÃO: não consegui apagar o papel %s: %v %s\nApague à mão: DROP OWNED BY %s; DROP ROLE %s;\n",
				*role, err, strings.TrimSpace(dbsetup.RedactVerifier(o)), *role, *role)
			return
		}
		fmt.Fprintf(stdout, "O papel %s criado agora foi apagado.\n", *role)
	}
	if err != nil || !strings.Contains(out, "OK: papel de monitoramento pronto") {
		fmt.Fprintf(stdout, "O script de GRANT falhou: %v\n%s\n", err, strings.TrimSpace(out))
		undo("Desfazendo.")
		return exitFailure
	}
	fmt.Fprintf(stdout, "Papel %s pronto (pg_monitor e CONNECT no banco postgres).\n", *role)
	e.Password = logging.NewSecret(pw)

	// 4) Login por senha: o serviço do agente vai entrar assim, pela rede local.
	err = setupLoginTest(ctx, e)
	if err != nil {
		code, msg := postgresql.Classify(err)
		fmt.Fprintf(stdout, "Login por senha em 127.0.0.1:%d recusado: %s [%s]\n"+
			"O pg_hba.conf precisa aceitar senha (scram-sha-256) para %s no banco postgres vindo de 127.0.0.1, ex.:\n"+
			"  %s\n"+
			"e listen_addresses precisa incluir localhost (hoje: %q).\n",
			srv.Port, msg, code, *role, dbsetup.HBARule(*role), p.listen)
		if code == postgresql.CodeAuthFailed {
			if hba = offerHBA(srv, *role, *allowHBA, *yes, stdout); hba != nil {
				err = retryLogin(func(c context.Context) error { return setupLoginTest(c, e) })
				if err != nil {
					fmt.Fprintln(stdout, "O login continuou recusado.")
				}
			}
		}
	}
	if err != nil {
		undo("Desfazendo.")
		return exitFailure
	}
	if code := check(e, stdout); code != exitOK {
		undo("\nNada foi gravado.")
		return code
	}
	return finishSetup(e, store, *noRestart, stdout, stderr, undo)
}

// misplacedSetupFlag devolve a primeira opção usada que é de outra engine.
func misplacedSetupFlag(fs *flag.FlagSet, engine string) (wrong string) {
	only := map[string]string{
		"allow-pg-hba":             "postgresql",
		"instance":                 "sqlserver",
		"trust-server-certificate": "sqlserver",
		"service":                  "oracle",
		"tls":                      "oracle",
		"host":                     "sqlserver oracle",
	}
	fs.Visit(func(f *flag.Flag) {
		if engines, ok := only[f.Name]; ok && wrong == "" && !strings.Contains(engines, engine) {
			wrong = f.Name
		}
	})
	return wrong
}

func pickServer(found []dbsetup.Server, port int, dirs []string, stderr io.Writer) (dbsetup.Server, int) {
	if len(found) == 0 {
		fmt.Fprintf(stderr, "nenhum PostgreSQL local encontrado (procurei sockets .s.PGSQL.* em %s).\n"+
			"Se o banco está em outro servidor, em contêiner ou na nuvem, use o caminho manual: db grants e db add.\n",
			strings.Join(dirs, ", "))
		return dbsetup.Server{}, exitUsage
	}
	if port != 0 {
		for _, s := range found {
			if s.Port == port {
				return s, exitOK
			}
		}
	} else if len(found) == 1 {
		return found[0], exitOK
	}
	if port != 0 {
		fmt.Fprintf(stderr, "nenhum PostgreSQL local na porta %d. Encontrados:\n", port)
	} else {
		fmt.Fprintln(stderr, "há mais de um PostgreSQL neste servidor; escolha com -port:")
	}
	for _, s := range found {
		fmt.Fprintf(stderr, "  -port %d   %s, usuário de sistema %s\n", s.Port, s.SocketDir, ownerName(s.OwnerUID))
	}
	return dbsetup.Server{}, exitUsage
}

func probe(ctx context.Context, srv dbsetup.Server, role string) (pgProbe, error) {
	in := fmt.Sprintf(`\set ADVISOR_LOGIN '%s'
SELECT concat_ws('|', current_setting('server_version_num'), current_setting('listen_addresses'),
  pg_catalog.pg_is_in_recovery(),
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN'),
  COALESCE((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN'), false),
  current_user, (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user));
`, role)
	out, err := runAsOwner(ctx, srv, in)
	if err != nil {
		return pgProbe{}, fmt.Errorf("%w %s", err, strings.TrimSpace(out))
	}
	var line string
	for _, l := range strings.Split(out, "\n") {
		if strings.Count(l, "|") == 6 {
			line = strings.TrimSpace(l)
		}
	}
	f := strings.Split(line, "|")
	if len(f) != 7 {
		return pgProbe{}, fmt.Errorf("resposta inesperada do psql: %q", strings.TrimSpace(out))
	}
	v, err := strconv.Atoi(f[0])
	if err != nil {
		return pgProbe{}, fmt.Errorf("versão inesperada %q", f[0])
	}
	return pgProbe{versionNum: v, listen: f[1], recovery: f[2] == "t", roleExists: f[3] == "t", roleSuper: f[4] == "t",
		current: f[5], isSuper: f[6] == "t"}, nil
}

func loginTest(ctx context.Context, e credentials.Entry) error {
	q, closeFn, err := connectPG(pgTargetOf(e))
	if err != nil {
		return err
	}
	defer closeFn()
	rows, err := q.Query(ctx, "", "SELECT 1")
	if err == nil && len(rows) != 1 {
		err = errors.New("SELECT 1 sem resposta")
	}
	return err
}
