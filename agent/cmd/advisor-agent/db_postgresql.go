package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"time"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/credentials"
)

// checkPostgreSQL testa conexão, versão, pg_monitor e uma coleta real, imprimindo o relatório.
func checkPostgreSQL(e credentials.Entry, w io.Writer) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	q, closeFn, err := connectPG(pgTargetOf(e))
	if err != nil {
		fmt.Fprintln(w, "Conexão: parâmetros inválidos —", err)
		return exitUsage
	}
	defer closeFn()

	scripts, err := postgresql.LoadScripts()
	if err != nil {
		fmt.Fprintln(w, "scripts de coleta inválidos:", err)
		return exitFailure
	}
	caps, err := postgresql.Detect(ctx, q, scripts)
	if err != nil {
		code, msg := postgresql.Classify(err)
		fmt.Fprintf(w, "Conexão: FALHOU — %s [%s]\n  detalhe: %s\n", msg, code, postgresql.RedactSQL(err.Error()))
		if code == postgresql.CodePermissionDenied {
			return exitPermission
		}
		return exitFailure
	}
	role := "primário"
	if caps.InRecovery {
		role = "réplica"
	}
	fmt.Fprintf(w, "Conexão: ok — %s (%s), %s, banco %s, login %s\n", postgresql.MajorName(caps.Version.Major),
		caps.Version.Raw, role, caps.Database, caps.Login)
	if problems := caps.Check(); len(problems) > 0 {
		for _, p := range problems {
			fmt.Fprintf(w, "Não suportado: %s [%s]\n", p.Message, p.Code)
		}
		return exitPermission
	}
	pgss := "não instalado (o agente não instala)"
	if caps.PgssSchema != "" {
		pgss = fmt.Sprintf("instalado pelo cliente (schema %s, versão %s)", caps.PgssSchema, caps.PgssVersion)
	}
	fmt.Fprintf(w, "Bancos: %d; pg_stat_statements: %s\n", len(caps.Databases), pgss)
	for _, warn := range caps.Warnings() {
		fmt.Fprintln(w, "Aviso:", warn)
	}

	missing := caps.MissingPermissions()
	miss := map[string]bool{}
	for _, p := range missing {
		miss[p.Name] = true
	}
	fmt.Fprintln(w, "Permissões:")
	for _, p := range caps.RequiredPermissions() {
		mark := "ok      "
		if miss[p.Name] {
			mark = "FALTANDO"
		}
		fmt.Fprintf(w, "  [%s] %s — %s\n", mark, p.Name, p.Why)
	}
	if len(missing) > 0 {
		fmt.Fprintln(w, "\nPeça a um superusuário para rodar exatamente:")
		for _, g := range postgresql.GrantStatements(caps.Login, missing) {
			fmt.Fprintln(w, "  "+g)
		}
		fmt.Fprintf(w, "(script completo desta versão: advisor-agent db grants -engine postgresql -version %d)\n",
			min(caps.Version.Major, postgresql.MaxTestedMajor))
		return exitPermission
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	col, err := postgresql.New(postgresql.Options{InstanceRef: e.InstanceRef, Querier: q, Log: log})
	if err != nil {
		fmt.Fprintln(w, err)
		return exitFailure
	}
	items := append(col.CollectFast(ctx), col.CollectSlow(ctx)...)
	byID := map[string]int{}
	for _, it := range items {
		byID[it.Collector] = len(it.Metrics)
	}
	fmt.Fprintln(w, "Coleta de teste:")
	code := exitOK
	for _, s := range col.Statuses() {
		switch s.State {
		case postgresql.StateOK:
			fmt.Fprintf(w, "  [ok      ] %s — %d métrica(s)\n", s.Collector, byID[s.Collector])
		case postgresql.StateDisabled:
			fmt.Fprintf(w, "  [desligado] %s — %s\n", s.Collector, s.ErrorMessage)
		default:
			fmt.Fprintf(w, "  [FALHOU  ] %s — %s [%s]\n", s.Collector, s.ErrorMessage, s.ErrorCode)
			if s.ErrorCode == postgresql.CodePermissionDenied && code == exitOK {
				code = exitPermission
			} else if code == exitOK {
				code = exitFailure
			}
		}
	}
	return code
}
