package main

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/logging"
)

type oraAdmin interface {
	oracle.Querier
	Exec(ctx context.Context, statements ...string) error
}

// connectOraAdmin é trocado nos testes.
var connectOraAdmin = func(t oracle.Target) (oraAdmin, func() error, error) {
	db, err := oracle.Open(t)
	if err != nil {
		return nil, nil, err
	}
	return db, db.Close, nil
}

const oracleRoot = "CDB$ROOT"

func planOracle(o setupOptions, e credentials.Entry, stdout, stderr io.Writer) (*setupPlan, int) {
	user := strings.ToUpper(o.user)
	if user != "" && !oracle.ValidMonitorUser(user) {
		fmt.Fprintln(stderr, "-user inválido: use letras, números, _, $ ou #, começando por letra (em CDB, começando por C##)")
		return nil, exitUsage
	}
	if o.host == "" {
		o.host = askValue(o, stdout, "Endereço do servidor Oracle", "127.0.0.1")
	}
	if o.service == "" {
		o.service = askValue(o, stdout, "Service name do Oracle (ex.: ORCLCDB para todas as PDBs, ou o de uma PDB)", "")
	}
	remote := !isLoopback(o.host)
	t := oracle.Target{Host: strings.TrimSpace(o.host), Port: o.port, Service: o.service, User: strings.ToUpper(cmpOr(o.adminUser, "SYS")), TLS: o.tls,
		SYSDBA: true, NativeEncryption: remote && (o.tls == "" || o.tls == "disable")}
	// Confere os campos antes de pedir a senha.
	t.Password = logging.NewSecret("-")
	if err := t.Validate(); err != nil {
		fmt.Fprintln(stderr, err)
		return nil, exitUsage
	}
	var err error
	if t.Password, err = adminPassword(o, t.User, stderr); err != nil {
		fmt.Fprintln(stderr, err)
		return nil, exitUsage
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	scripts, err := oracle.LoadScripts()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, exitFailure
	}
	q, closeFn, err := connectOraAdmin(t)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, exitFailure
	}
	refuse := func(code int, format string, a ...any) (*setupPlan, int) {
		closeFn()
		fmt.Fprintf(stderr, format+"\n", a...)
		return nil, code
	}
	caps, err := oracle.Detect(ctx, q, scripts)
	if err != nil {
		hint := "Confira o endereço, a porta, o service name e a senha de " + t.User + ", que precisa poder entrar como SYSDBA pela rede."
		if t.NativeEncryption {
			hint += "\nO comando exige criptografia na rede. Se o servidor não aceita a nativa do Oracle, use -tls verify-full ou o caminho manual."
		}
		return refuse(exitFailure, "não consegui entrar no Oracle como %s (SYSDBA): %s\n%s", t.User, oracle.RedactSQL(err.Error()), hint)
	}
	if problems := caps.Check(); len(problems) > 0 {
		return refuse(exitPermission, "não suportado: %s", problems[0].Message)
	}
	if !strings.EqualFold(caps.Role, "PRIMARY") || !strings.EqualFold(caps.OpenMode, "READ WRITE") {
		return refuse(exitUsage, "este banco é uma réplica ou está só para leitura (%s, %s): o usuário não pode ser criado aqui.\n"+
			"Rode o db setup no primário; aqui, use db add com o mesmo usuário.", strings.ToLower(caps.Role), strings.ToLower(caps.OpenMode))
	}
	if user == "" {
		user = strings.ToUpper(SetupDefaultRole)
		if caps.CDB {
			user = "C##" + user
		}
	}
	if caps.CDB && !strings.HasPrefix(user, "C##") {
		return refuse(exitUsage, "num CDB o nome do usuário precisa começar com C## (ex.: -user C##%s)", user)
	}
	if caps.CDB && caps.ConName != oracleRoot {
		// O usuário é comum e só pode ser criado no root; a coleta continua no serviço pedido.
		if err := q.Exec(ctx, "ALTER SESSION SET CONTAINER = "+oracleRoot); err != nil {
			return refuse(exitFailure, "não consegui passar da PDB %s para o %s: %v\nRepita com o service name do CDB, ou use o caminho manual.", caps.ConName, oracleRoot, err)
		}
	}
	rows, err := q.Query(ctx, "SELECT COUNT(*) AS n FROM dba_users WHERE username = '"+user+"'")
	if err != nil || len(rows) != 1 {
		return refuse(exitFailure, "não consegui conferir se o usuário %s já existe: %v", user, err)
	}
	p := &setupPlan{entry: e, close: closeFn, kept: intOf(rows[0]["n"]) != 0}
	if p.kept && !o.reuse {
		return refuse(exitUsage, "o usuário %s já existe neste Oracle e o db setup não troca a senha de um usuário em uso.\n"+
			"Escolha outro nome (ex.: -user %s_2) ou, se ninguém mais usa esse usuário, repita com -reuse-role.", user, user)
	}
	script, err := oracle.GrantScriptFor(caps.Version.Major)
	if err != nil {
		return refuse(exitFailure, "%v", err)
	}

	p.entry.Host, p.entry.Port, p.entry.Service, p.entry.SSLMode, p.entry.User = t.Host, t.Port, t.Service, t.TLS, user
	p.entry.Name = cmpOr(p.entry.Name, "Oracle "+t.Service)
	p.create = func(ctx context.Context, password string) error {
		block, err := oracle.GrantBlock(script.Text, user, password)
		if err != nil {
			return err
		}
		return q.Exec(ctx, block)
	}
	drop := `DROP USER "` + user + `"`
	p.undo = func(ctx context.Context) error {
		err := q.Exec(ctx, drop)
		if oracle.OraCode(err) == 1918 { // O usuário não chegou a ser criado.
			return nil
		}
		return err
	}
	p.undoHint = drop + ";"
	p.notes = func(ctx context.Context) []string {
		rows, err := q.Query(ctx, "SELECT p.limit AS days FROM dba_users u JOIN dba_profiles p ON p.profile = u.profile"+
			" WHERE u.username = '"+user+"' AND p.resource_name = 'PASSWORD_LIFE_TIME'")
		if err != nil || len(rows) != 1 {
			return nil
		}
		if days := intOf(rows[0]["days"]); days > 0 {
			return []string{fmt.Sprintf("a política deste Oracle vence a senha do usuário em %d dias, e a coleta para. Antes disso, rode este comando de novo com -reuse-role, ou peça ao DBA um perfil sem vencimento para %s.", days, user)}
		}
		return nil
	}

	action := "criar o usuário " + user
	if p.kept {
		action = "reaplicar as permissões do usuário existente " + user + " e TROCAR a senha dele (quem usa a senha atual perde o acesso),"
	}
	p.what = fmt.Sprintf("%s:%d/%s (%s)", t.Host, cmpOr(t.Port, oracle.DefaultPort), t.Service, oracle.ReleaseName(caps.Version))
	p.steps = []string{
		fmt.Sprintf("Como %s (SYSDBA), %s só com leitura das visões de desempenho (script %s, o mesmo de db grants).", t.User, action, script.File),
		"Gerar uma senha aleatória, que não aparece na tela, no log nem em argumentos de processo.",
		"Testar o login, as permissões e uma coleta real. Se falhar, " + map[bool]string{true: "a senha nova continua valendo.", false: "o usuário criado é apagado."}[p.kept],
		"Gravar a credencial neste servidor (nada vai para a plataforma)" + map[bool]string{true: ".", false: " e reiniciar o serviço do agente."}[o.noRestart],
	}
	return p, exitOK
}
