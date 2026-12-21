// Comando advisor-agent: agente local do AI Database Advisor.
//
// Uso:
//
//	advisor-agent [-config caminho]   roda o agente até SIGINT/SIGTERM
//	advisor-agent -check-config       valida a configuração e sai
//	advisor-agent -version            mostra a versão
//
// Códigos de saída: 0 ok, 1 erro de execução, 2 configuração inválida.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"advisor/agent/internal/app"
	"advisor/agent/internal/config"
	"advisor/agent/internal/logging"
)

// version é gravada no build: -ldflags "-X main.version=1.2.3".
var version = "0.0.0-dev"

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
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

	cfg, err := config.Load(*cfgPath, os.Getenv)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	if *check {
		fmt.Fprintln(stdout, "configuração válida:", *cfgPath)
		return 0
	}
	level, err := logging.Level(cfg.LogLevel)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	log := logging.New(stderr, level, version)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	a, err := app.New(cfg, log, version, nil)
	if err != nil {
		log.Error("falha ao iniciar o agente", "err", err)
		return 1
	}
	if err := a.Run(ctx); err != nil {
		log.Error("agente terminou com erro", "err", err)
		return 1
	}
	return 0
}
