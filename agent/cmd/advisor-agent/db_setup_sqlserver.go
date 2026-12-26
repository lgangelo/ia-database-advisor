package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/dbsetup"
)

type sqlAdmin interface {
	sqlserver.Querier
	Exec(ctx context.Context, batches ...string) error
}

// Trocados nos testes.
var (
	localSQLServers = dbsetup.LocalSQLServers
	connectSQLAdmin = func(t sqlserver.Target) (sqlAdmin, func() error, error) {
		db, err := sqlserver.Open(t)
		if err != nil {
			return nil, nil, err
		}
		return db, db.Close, nil
	}
)

const tcpHelp = "Ligue o TCP/IP no SQL Server Configuration Manager (Protocolos da instância, TCP/IP, Habilitado) e reinicie o serviço do SQL Server quando puder. Depois rode este comando de novo."

func planSQLServer(o setupOptions, e credentials.Entry, stdout, stderr io.Writer) (*setupPlan, int) {
	windows := setupGOOS() == "windows"
	if o.host == "" {
		o.host = askValue(o, stdout, "Endereço do SQL Server (servidor, servidor\\instância ou servidor,porta)", "127.0.0.1")
	}
	host, instance, port, err := parseSQLHost(o.host, o.instance, o.port)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, exitUsage
	}
	if windows && isLoopback(host) && port == 0 {
		if found := localSQLServers(); len(found) > 0 {
			s, ok := dbsetup.PickSQLServer(found, instance)
			if !ok {
				fmt.Fprintln(stderr, "escolha com -instance uma das instâncias do SQL Server desta máquina:")
				for _, f := range found {
					fmt.Fprintf(stderr, "  -instance %s\n", f.Label())
				}
				return nil, exitUsage
			}
			if !s.TCP {
				fmt.Fprintf(stderr, "a instância %s está com o TCP/IP desligado, e o agente conecta por TCP/IP.\n%s\n", s.Label(), tcpHelp)
				return nil, exitFailure
			}
			instance, port = s.Instance, s.Port
		}
	}
	if strings.EqualFold(instance, dbsetup.SQLDefaultInstance) {
		instance = ""
	}

	// Acesso de administrador: no Windows, a conta de quem roda o comando; senão, um login SQL.
	t := sqlserver.Target{Host: host, Port: port, Instance: instance, Encrypt: sqlserver.EncryptTrue,
		TrustServerCertificate: o.trust || isLoopback(host), AppName: "advisor-agent-setup"}
	who := "a sua conta do Windows"
	if windows && o.adminUser == "" {
		t.Integrated = true
	} else {
		t.User = cmpOr(o.adminUser, "sa")
		who = "o login " + t.User
		if t.Password, err = adminPassword(o, t.User, stderr); err != nil {
			fmt.Fprintln(stderr, err)
			return nil, exitUsage
		}
	}
	q, closeFn, caps, err := openSQLAdmin(t)
	if isCertificateError(err) && !t.TrustServerCertificate {
		fmt.Fprintf(stdout, "O certificado de %s não pôde ser conferido (comum no SQL Server, que cria o próprio certificado).\n"+
			"A conexão continua criptografada, mas sem a certeza de que o servidor é o verdadeiro. Se alguém estiver\n"+
			"no meio do caminho, pode ler a senha de administrador. Aceite só se confiar nesta rede.\n", host)
		if o.yes || !confirm(stdout, "Aceitar este certificado? [s/N] ") {
			fmt.Fprintln(stderr, "nada foi feito. Instale um certificado válido no SQL Server ou repita com -trust-server-certificate.")
			return nil, exitFailure
		}
		t.TrustServerCertificate = true
		q, closeFn, caps, err = openSQLAdmin(t)
	}
	if err != nil {
		code, msg := sqlserver.Classify(err)
		fmt.Fprintf(stderr, "não consegui entrar no SQL Server %s com %s: %s [%s]\n  detalhe: %v\n", host, who, msg, code, err)
		switch {
		case code == sqlserver.CodeAuthFailed && t.Integrated:
			fmt.Fprintln(stderr, "Se a sua conta do Windows não é administradora do SQL Server, repita com -admin-user sa (a senha é pedida sem eco).")
		case code == sqlserver.CodeConnection && windows:
			fmt.Fprintln(stderr, "Confira o endereço e a porta. "+tcpHelp)
		case code == sqlserver.CodeConnection:
			fmt.Fprintln(stderr, "Confira o endereço, a porta e o firewall entre esta máquina e o banco.")
		}
		return nil, exitFailure
	}
	refuse := func(code int, format string, a ...any) (*setupPlan, int) {
		closeFn()
		fmt.Fprintf(stderr, format+"\n", a...)
		return nil, code
	}
	if problems := caps.Check(); len(problems) > 0 {
		return refuse(exitPermission, "não suportado: %s", problems[0].Message)
	}
	if !caps.Sysadmin {
		return refuse(exitPermission, "%s entrou, mas não é sysadmin neste SQL Server. Use outro com -admin-user, ou peça ao DBA pelo caminho manual (db grants e db add).", who)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	rows, err := q.Query(ctx, "", "SELECT CONVERT(int, SERVERPROPERTY('IsIntegratedSecurityOnly')) AS windows_only")
	if err != nil || len(rows) != 1 {
		return refuse(exitFailure, "não consegui ler o modo de autenticação do SQL Server: %v", err)
	}
	p := &setupPlan{entry: e, close: closeFn}
	login := cmpOr(o.user, SetupDefaultRole)
	if intOf(rows[0]["windows_only"]) == 1 {
		account, local := serviceLogin(host)
		if !windows || !local {
			return refuse(exitUsage, "este SQL Server só aceita contas do Windows, e não está na mesma máquina de um agente Windows: use o caminho manual (db grants e db add -auth windows)")
		}
		if o.user != "" {
			return refuse(exitUsage, "este SQL Server só aceita contas do Windows: rode sem -user, que o agente entra como %s", account)
		}
		login, p.noPassword = account, true
	}
	rows, err = q.Query(ctx, "", fmt.Sprintf(`SELECT
  (SELECT COUNT(*) FROM sys.server_principals WHERE name = N'%[1]s') AS login_exists,
  ISNULL(IS_SRVROLEMEMBER('sysadmin', N'%[1]s'), 0) AS login_sysadmin,
  (SELECT COUNT(*) FROM msdb.sys.database_principals WHERE name = N'%[1]s') AS msdb_user`, login))
	if err != nil || len(rows) != 1 {
		return refuse(exitFailure, "não consegui conferir se o login %s já existe: %v", login, err)
	}
	p.kept = intOf(rows[0]["login_exists"]) != 0
	switch {
	case p.kept && intOf(rows[0]["login_sysadmin"]) != 0:
		return refuse(exitUsage, "o login %s já existe e é sysadmin: o agente só usa login sem privilégio de administrador", login)
	case p.kept && !p.noPassword && !o.reuse:
		return refuse(exitUsage, "o login %s já existe neste SQL Server e o db setup não troca a senha de um login em uso.\n"+
			"Escolha outro nome (ex.: -user %s_2) ou, se ninguém mais usa esse login, repita com -reuse-role.", login, login)
	}
	script, err := sqlserver.GrantScriptFor(caps.Version.Major)
	if err != nil {
		return refuse(exitFailure, "%v", err)
	}

	p.entry.Host, p.entry.Port, p.entry.Instance = host, port, instance
	p.entry.Encrypt, p.entry.TrustServerCertificate = t.Encrypt, t.TrustServerCertificate
	p.entry.Name = cmpOr(p.entry.Name, "SQL Server "+host)
	quoted := sqlserver.QuoteName(login)
	var before []string
	action := "criar o login " + login
	switch {
	case p.noPassword:
		p.entry.Auth, p.entry.User = credentials.AuthWindows, ""
		action = "criar o login da conta do serviço do agente (" + login + "), sem senha,"
		if p.kept {
			action = "reaplicar as permissões da conta do serviço do agente (" + login + "),"
		} else {
			before = append(before, "CREATE LOGIN "+quoted+" FROM WINDOWS WITH DEFAULT_DATABASE = [master];")
		}
	case p.kept:
		p.entry.User = login
		action = "reaplicar as permissões do login existente " + login + " e TROCAR a senha dele (quem usa a senha atual perde o acesso),"
	default:
		p.entry.User = login
	}
	p.create = func(ctx context.Context, password string) error {
		batches := append([]string{}, before...)
		if p.noPassword {
			password = "nao-usada" // O login já existe quando o script roda: ele só aplica os GRANTs.
		} else if p.kept {
			batches = append(batches, "ALTER LOGIN "+quoted+" WITH PASSWORD = N'"+password+"' UNLOCK;\nALTER LOGIN "+quoted+" ENABLE;")
		}
		grants, err := sqlserver.GrantBatches(script.Text, login, password)
		if err != nil {
			return err
		}
		return q.Exec(ctx, append(batches, grants...)...)
	}
	dropUser := intOf(rows[0]["msdb_user"]) == 0
	p.undo = func(ctx context.Context) error {
		var batches []string
		if dropUser {
			batches = append(batches, "USE msdb;", fmt.Sprintf("IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'%s') DROP USER %s;", login, quoted))
		}
		return q.Exec(ctx, append(batches, "USE master;", fmt.Sprintf("IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'%s') DROP LOGIN %s;", login, quoted))...)
	}
	p.undoHint = fmt.Sprintf("USE msdb; DROP USER %[1]s; USE master; DROP LOGIN %[1]s;", quoted)

	where := host
	if instance != "" {
		where += `\` + instance
	}
	p.what = fmt.Sprintf("%s (%s)", where, sqlserver.ProductName(caps.Version.Major))
	p.steps = []string{
		fmt.Sprintf("Com %s, %s só com leitura das visões de desempenho e das datas de backup (script %s, o mesmo de db grants).", who, action, script.File),
	}
	if p.noPassword {
		p.steps = append(p.steps, "Testar uma coleta real com a sua conta. O serviço vai entrar com a conta dele, que recebe as permissões do passo 1.")
	} else {
		p.steps = append(p.steps, "Gerar uma senha aleatória, que não aparece na tela, no log nem em argumentos de processo.",
			"Testar o login, as permissões e uma coleta real. Se falhar, "+map[bool]string{true: "a senha nova continua valendo.", false: "o login criado é apagado."}[p.kept])
	}
	p.steps = append(p.steps, "Gravar a credencial neste servidor (nada vai para a plataforma)"+map[bool]string{true: ".", false: " e reiniciar o serviço do agente."}[o.noRestart])
	return p, exitOK
}

func openSQLAdmin(t sqlserver.Target) (sqlAdmin, func() error, sqlserver.Capabilities, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var caps sqlserver.Capabilities
	scripts, err := sqlserver.LoadScripts()
	if err != nil {
		return nil, nil, caps, err
	}
	q, closeFn, err := connectSQLAdmin(t)
	if err != nil {
		return nil, nil, caps, err
	}
	if caps, err = sqlserver.Detect(ctx, q, scripts); err != nil {
		closeFn()
		return nil, nil, caps, err
	}
	return q, closeFn, caps, nil
}

// isCertificateError reconhece pelo texto: o go-mssqldb junta o erro do TLS sem envolver o original.
func isCertificateError(err error) bool {
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	return strings.Contains(err.Error(), "x509:") || strings.Contains(err.Error(), "failed to verify certificate")
}
