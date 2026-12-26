// Comando advisor-agent: agente local do AI Database Advisor.
//
// Uso:
//
//	advisor-agent [-config caminho]               roda o agente até SIGINT/SIGTERM (ou parada do serviço)
//	advisor-agent enroll [-config caminho] [-token aet_…]
//	                                              troca o token de uso único pela credencial
//	advisor-agent -check-config                   valida a configuração e sai
//	advisor-agent -version                        mostra a versão
//	advisor-agent db <comando>                    cadastra e testa bancos (db add|test|list|remove|grants)
//	advisor-agent backup <comando>                acompanha backups feitos por script (backup setup|add|run|list|remove)
//	advisor-agent host                            mostra as métricas deste servidor, sem enviar (Linux)
//
// O token do enroll também pode vir de ADVISOR_AGENT_ENROLLMENT_TOKEN (é o que os instaladores
// usam, para o token não aparecer na lista de processos).
//
// Códigos de saída: 0 ok, 1 erro de execução, 2 configuração/uso inválido, 3 sem credencial.

// O certificado autoassinado que o SQL Server 2017 gera tem número de série negativo, que o Go
// recusa desde a 1.23. Esta opção volta a aceitar só esse formato de serial; a validação da cadeia
// e do nome continua igual (SECURITY.md, DECISIONS T-94). Vale só para este binário.
//
//go:debug x509negativeserial=1
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"advisor/agent/internal/app"
	"advisor/agent/internal/config"
	"advisor/agent/internal/identity"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/platform"
	"advisor/agent/internal/service"
	"advisor/agent/internal/transport"
)

// version é gravada no build: -ldflags "-X main.version=1.2.3".
var version = "0.0.0-dev"

// TokenEnv é a variável de ambiente com o token de enrollment.
const TokenEnv = "ADVISOR_AGENT_ENROLLMENT_TOKEN"

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "enroll" {
		return runEnroll(args[1:], stdout, stderr, os.Getenv)
	}
	if len(args) > 0 && args[0] == "db" {
		return runDB(args[1:], stdout, stderr)
	}
	if len(args) > 0 && args[0] == "backup" {
		return runBackup(args[1:], stdout, stderr)
	}
	if len(args) > 0 && args[0] == "host" {
		return runHost(args[1:], stdout, stderr)
	}
	fs := flag.NewFlagSet("advisor-agent", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgPath := fs.String("config", config.DefaultPath(), "arquivo de configuração JSON")
	check := fs.Bool("check-config", false, "valida a configuração e sai")
	showVersion := fs.Bool("version", false, "mostra a versão e sai")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *showVersion {
		fmt.Fprintln(stdout, "advisor-agent", version)
		return 0
	}
	if *check {
		if _, err := config.Load(*cfgPath, os.Getenv); err != nil {
			fmt.Fprintln(stderr, err)
			return 2
		}
		fmt.Fprintln(stdout, "configuração válida:", *cfgPath)
		return 0
	}

	isService, err := service.IsService()
	if err != nil {
		fmt.Fprintln(stderr, "não foi possível detectar o modo serviço:", err)
		return 1
	}
	if isService {
		// Serviço do Windows: não há console; o log vai para <pasta da config>\logs.
		return service.Run(func(ctx context.Context) int {
			w, closeLog, err := openServiceLog(filepath.Join(filepath.Dir(*cfgPath), "logs"))
			if err != nil {
				return 1
			}
			defer closeLog()
			return runAgent(ctx, *cfgPath, w)
		})
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return runAgent(ctx, *cfgPath, stderr)
}

func runAgent(ctx context.Context, cfgPath string, logOut io.Writer) int {
	cfg, err := config.Load(cfgPath, os.Getenv)
	if err != nil {
		fmt.Fprintln(logOut, err)
		return 2
	}
	level, err := logging.Level(cfg.LogLevel)
	if err != nil {
		fmt.Fprintln(logOut, err)
		return 2
	}
	log := logging.New(logOut, level, version)
	id, err := identity.Load(cfg.DataDir)
	if err != nil {
		log.Error("credencial do agente indisponível", "err", err, "data_dir", cfg.DataDir)
		if errors.Is(err, identity.ErrNotEnrolled) {
			return 3
		}
		return 1
	}
	hostname := hostName()
	a, err := app.New(cfg, log, version, hostname, id)
	if err != nil {
		log.Error("falha ao iniciar o agente", "err", err)
		return 1
	}
	registerHostCollector(a, log, version)
	for _, closeFn := range registerCollectors(a, cfg, log, version) {
		defer closeFn()
	}
	if err := a.Run(ctx); err != nil {
		log.Error("agente terminou com erro", "err", err)
		return 1
	}
	return 0
}

func runEnroll(args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("advisor-agent enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgPath := fs.String("config", config.DefaultPath(), "arquivo de configuração JSON")
	token := fs.String("token", "", "token de enrollment (aet_…); padrão: $"+TokenEnv)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *token == "" {
		*token = strings.TrimSpace(getenv(TokenEnv))
	}
	if !strings.HasPrefix(*token, "aet_") {
		fmt.Fprintln(stderr, "informe o token de enrollment gerado no app (-token aet_… ou "+TokenEnv+")")
		return 2
	}
	cfg, err := config.Load(*cfgPath, getenv)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	client, err := transport.NewClient(transport.ClientOptions{
		BaseURL:        cfg.PlatformURL,
		RequestTimeout: cfg.Transport.RequestTimeout.D(),
		Version:        version,
	})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	hostname := hostName()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	id, interval, err := platform.Enroll(ctx, client, *token, version,
		platform.Machine{Hostname: hostname, OSVersion: osVersion()}, time.Now())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if _, err := identity.Load(cfg.DataDir); err == nil {
		fmt.Fprintln(stdout, "credencial anterior substituída")
	}
	if err := identity.Save(cfg.DataDir, id); err != nil {
		fmt.Fprintln(stderr, "não foi possível gravar a credencial:", err)
		return 1
	}
	fmt.Fprintf(stdout, "agente registrado: %s (heartbeat a cada %s); credencial em %s\n",
		id.AgentID, interval, identity.Path(cfg.DataDir))
	return 0
}

// hostName devolve o nome da máquina (o contrato exige 1..253 caracteres).
func hostName() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "desconhecido"
	}
	if len(h) > 253 {
		h = h[:253]
	}
	return h
}

// osVersion lê o nome da distribuição no Linux (informativo; vazio se indisponível).
func osVersion() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "PRETTY_NAME="); ok {
			v = strings.Trim(v, `"`)
			if len(v) > 200 {
				v = v[:200]
			}
			return v
		}
	}
	return ""
}

// openServiceLog abre o arquivo de log do serviço Windows, girando para .1 acima de 10 MiB.
func openServiceLog(dir string) (io.Writer, func(), error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, err
	}
	p := filepath.Join(dir, "advisor-agent.log")
	if fi, err := os.Stat(p); err == nil && fi.Size() > 10<<20 {
		_ = os.Rename(p, p+".1")
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, nil, err
	}
	return f, func() { _ = f.Close() }, nil
}
