package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"

	"advisor/agent/internal/credentials"
	"advisor/agent/internal/dbsetup"
	"advisor/agent/internal/logging"
)

// db setup do SQL Server e do Oracle (T-156). Os dois entram pela rede com um acesso de
// administrador usado só durante o comando: a senha é digitada sem eco e nunca é gravada. Por isso
// servem também para banco em outro servidor ou em contêiner.

// Trocados nos testes.
var (
	setupElevated = elevatedOS
	undoWait      = time.Second
)

// setupOptions são as opções do db setup que o SQL Server e o Oracle usam.
type setupOptions struct {
	engine     string
	host       string
	port       int
	instance   string
	service    string
	tls        string
	user       string
	adminUser  string
	adminStdin bool
	trust      bool
	reuse      bool
	yes        bool
	noRestart  bool
}

// setupPlan é o que cada engine descobriu e vai fazer.
type setupPlan struct {
	entry credentials.Entry
	// what e steps são o texto mostrado antes da confirmação.
	what  string
	steps []string
	// noPassword: o login é a conta do Windows do serviço; nenhuma senha é gerada.
	noPassword bool
	// kept: o login já existia; se algo falhar, ele não é apagado.
	kept   bool
	create func(ctx context.Context, password string) error
	undo   func(ctx context.Context) error
	// undoHint são os comandos para apagar à mão, se o undo falhar.
	undoHint string
	// notes são avisos mostrados no fim, depois de gravar.
	notes func(ctx context.Context) []string
	close func() error
}

func dbSetupNetwork(o setupOptions, e credentials.Entry, cfgPath string, stdout, stderr io.Writer) int {
	if setupGOOS() == "windows" {
		if !setupElevated() {
			fmt.Fprintln(stderr, "abra o PowerShell como administrador e rode de novo: o comando grava a credencial do agente e reinicia o serviço")
			return exitUsage
		}
	} else if setupEUID() != 0 {
		fmt.Fprintln(stderr, "rode com sudo: o comando grava a credencial do agente e reinicia o serviço")
		return exitUsage
	}
	store, ok := openStore(cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	prepare := planSQLServer
	if o.engine == "oracle" {
		prepare = planOracle
	}
	p, code := prepare(o, e, stdout, stderr)
	if p == nil {
		return code
	}
	defer p.close()

	fmt.Fprintf(stdout, "O que este comando vai fazer em %s:\n", p.what)
	for i, s := range p.steps {
		fmt.Fprintf(stdout, "  %d. %s\n", i+1, s)
	}
	fmt.Fprintln(stdout, "O acesso de administrador só é usado agora e não é gravado. O servidor de banco não é reiniciado.")
	if !o.yes && !confirm(stdout, "Continuar? [s/N] ") {
		fmt.Fprintln(stdout, "Nada foi feito.")
		return exitFailure
	}

	// O prazo só começa depois da confirmação.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	var pw string
	if !p.noPassword {
		var err error
		if pw, err = dbsetup.NewPolicyPassword(); err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailure
		}
		p.entry.Password = logging.NewSecret(pw)
	}
	undo := func(reason string) {
		fmt.Fprintln(stdout, reason)
		if p.kept {
			fmt.Fprintln(stdout, "O login já existia e não foi apagado. Se a senha dele foi trocada, a antiga não volta.")
			return
		}
		undoLogin(p, stdout)
	}
	if err := p.create(ctx, pw); err != nil {
		msg := err.Error()
		if pw != "" {
			msg = strings.ReplaceAll(msg, pw, logging.Redacted)
		}
		fmt.Fprintf(stdout, "Não consegui criar o login de monitoramento: %s\n", msg)
		undo("Desfazendo.")
		return exitFailure
	}
	fmt.Fprintln(stdout, "Login de monitoramento pronto.")
	if code := check(p.entry, stdout); code != exitOK {
		undo("\nNada foi gravado.")
		return code
	}
	code = finishSetup(p.entry, store, o.noRestart, stdout, stderr, undo)
	if code == exitOK && p.notes != nil {
		for _, n := range p.notes(ctx) {
			fmt.Fprintln(stdout, "Aviso:", n)
		}
	}
	return code
}

// undoLogin apaga o login criado agora. Tenta de novo por alguns segundos: o banco recusa apagar um
// login enquanto a sessão do teste não terminou de fechar.
func undoLogin(p *setupPlan, stdout io.Writer) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var err error
	for range 5 {
		if err = p.undo(ctx); err == nil {
			fmt.Fprintln(stdout, "O login criado agora foi apagado.")
			return
		}
		time.Sleep(undoWait)
	}
	fmt.Fprintf(stdout, "ATENÇÃO: não consegui apagar o login criado: %v\nApague à mão: %s\n", err, p.undoHint)
}

// finishSetup grava a credencial e reinicia o serviço (as três engines).
func finishSetup(e credentials.Entry, store *credentials.Store, noRestart bool, stdout, stderr io.Writer, undo func(string)) int {
	e.AddedAt = time.Now().UTC().Truncate(time.Second)
	if err := store.Put(e); err != nil {
		fmt.Fprintln(stderr, "falha ao gravar a credencial:", err)
		undo("Desfazendo.")
		return exitFailure
	}
	fmt.Fprintf(stdout, "\nBanco %q cadastrado (%s).\n", e.Name, store.Path())
	if noRestart {
		fmt.Fprintln(stdout, "Reinicie o serviço do agente para começar a coletar.")
		return exitOK
	}
	if err := restartAgent(); err != nil {
		command := "sudo systemctl restart advisor-agent"
		if setupGOOS() == "windows" {
			command = "Restart-Service AdvisorAgent"
		}
		fmt.Fprintf(stdout, "Não consegui reiniciar o serviço (%v). Rode: %s\n", err, command)
		return exitOK
	}
	fmt.Fprintln(stdout, "Serviço do agente reiniciado: a primeira coleta chega à plataforma em instantes.")
	return exitOK
}

// askValue pergunta um valor no terminal. Sem resposta, ou sem ninguém para responder, vale o padrão.
func askValue(o setupOptions, stdout io.Writer, question, def string) string {
	if o.yes || o.adminStdin {
		return def
	}
	if def != "" {
		question += " [" + def + "]"
	}
	fmt.Fprintf(stdout, "%s: ", question)
	line, _ := readLine(stdinFile)
	if line = strings.TrimSpace(line); line == "" {
		return def
	}
	return line
}

// adminPassword lê a senha do administrador, sem eco.
func adminPassword(o setupOptions, user string, stderr io.Writer) (logging.Secret, error) {
	pw, err := readPassword(o.adminStdin, user, stderr)
	if err != nil {
		return logging.Secret{}, errors.New(strings.ReplaceAll(err.Error(), "-password-stdin", "-admin-password-stdin"))
	}
	if pw == "" {
		return logging.Secret{}, errors.New("a senha do administrador não pode ser vazia")
	}
	return logging.NewSecret(pw), nil
}

// isLoopback diz se a conexão não sai desta máquina.
func isLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

var hostRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$`)

// parseSQLHost aceita o endereço como se escreve no SQL Server: servidor, servidor\instância e
// servidor,porta. O que veio nas opções -instance e -port vale mais.
func parseSQLHost(text, instance string, port int) (string, string, int, error) {
	host := strings.TrimSpace(text)
	if h, p, ok := strings.Cut(host, ","); ok {
		n, err := strconv.Atoi(strings.TrimSpace(p))
		if err != nil || n < 1 || n > 65535 {
			return "", "", 0, fmt.Errorf("porta inválida em %q", text)
		}
		host = strings.TrimSpace(h)
		if port == 0 {
			port = n
		}
	}
	if h, i, ok := strings.Cut(host, `\`); ok {
		host = h
		if instance == "" {
			instance = i
		}
	}
	switch strings.ToLower(host) {
	case "", ".", "(local)", "localhost":
		host = "127.0.0.1"
	}
	if net.ParseIP(host) == nil && !hostRe.MatchString(host) {
		return "", "", 0, fmt.Errorf("endereço inválido: %q", text)
	}
	if instance != "" && !instanceRe.MatchString(instance) {
		return "", "", 0, fmt.Errorf("nome de instância inválido: %q", instance)
	}
	return host, instance, port, nil
}

var instanceRe = regexp.MustCompile(`^[A-Za-z0-9_$#]{1,16}$`)

// intOf lê um número vindo do banco, qualquer que seja o tipo do driver; -1 quando não é número.
func intOf(v any) int {
	if b, ok := v.([]byte); ok {
		v = string(b)
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(fmt.Sprint(v)), 64)
	if err != nil {
		return -1
	}
	return int(f)
}
