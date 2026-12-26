package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/credentials"
)

// checkOracle testa conexão, versão, RAC, CDB/PDB, permissões e uma coleta real, imprimindo o relatório.
func checkOracle(e credentials.Entry, w io.Writer) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	q, closeFn, err := connectOra(oraTargetOf(e))
	if err != nil {
		fmt.Fprintln(w, "Conexão: parâmetros inválidos —", err)
		return exitUsage
	}
	defer closeFn()

	scripts, err := oracle.LoadScripts()
	if err != nil {
		fmt.Fprintln(w, "scripts de coleta inválidos:", err)
		return exitFailure
	}
	caps, err := oracle.Detect(ctx, q, scripts)
	if err != nil {
		code, msg := oracle.Classify(err)
		fmt.Fprintf(w, "Conexão: FALHOU — %s [%s]\n  detalhe: %s\n", msg, code, oracle.RedactSQL(err.Error()))
		if code == oracle.CodePermissionDenied {
			return exitPermission
		}
		return exitFailure
	}
	if caps.Version.Major > 0 {
		kind := "não-CDB"
		if caps.CDB {
			kind = fmt.Sprintf("CDB, contêiner %s, PDBs visíveis: %d", caps.ConName, caps.PDBsVisible)
		}
		fmt.Fprintf(w, "Conexão: ok — %s (%s), edição %s, %s, %s, usuário %s\n", oracle.ReleaseName(caps.Version),
			caps.Version.Raw, caps.Edition, strings.ToLower(caps.Role), kind, caps.Login)
		fmt.Fprintf(w, "Contêineres coletados: %s\n", strings.Join(caps.Databases, ", "))
	} else {
		fmt.Fprintln(w, "Conexão: ok — login aceito, mas o usuário não lê o dicionário (versão desconhecida)")
	}
	for _, warn := range caps.Warnings() {
		fmt.Fprintln(w, "Aviso:", warn)
	}

	missing := caps.MissingPermissions()
	required := 0 // as opcionais (backup, banco de reserva e rotinas) não impedem o cadastro
	miss := map[string]bool{}
	for _, p := range missing {
		miss[p.Name] = true
		if !p.Optional {
			required++
		}
	}
	fmt.Fprintln(w, "Permissões:")
	for _, p := range caps.RequiredPermissions() {
		mark := "ok      "
		if miss[p.Name] {
			mark = "FALTANDO"
			if p.Optional {
				mark = "opcional"
			}
		}
		fmt.Fprintf(w, "  [%s] %s — %s\n", mark, p.Name, p.Why)
	}
	problems := caps.Check()
	if len(missing) > 0 {
		login := caps.Login
		if login == "" {
			login = strings.ToUpper(e.User)
		}
		where := "como SYSDBA"
		if caps.CDB {
			where = "como SYSDBA no CDB$ROOT"
		}
		fmt.Fprintf(w, "\nPeça ao DBA para rodar exatamente (%s):\n", where)
		for _, g := range oracle.GrantStatements(login, missing, caps.CDB) {
			fmt.Fprintln(w, "  "+g)
		}
		release := 19
		if caps.Version.Major == 21 {
			release = 21
		} else if caps.Version.Major >= 23 {
			release = 26
		}
		fmt.Fprintf(w, "(script completo desta versão: advisor-agent db grants -engine oracle -version %d)\n", release)
		if required > 0 {
			return exitPermission
		}
		fmt.Fprintln(w, "Só faltam leituras opcionais: backup, banco de reserva ou rotinas ficam sem verificação até liberar.")
	}
	if len(problems) > 0 {
		for _, p := range problems {
			fmt.Fprintf(w, "Não suportado: %s [%s]\n", p.Message, p.Code)
		}
		return exitPermission
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	col, err := oracle.New(oracle.Options{InstanceRef: e.InstanceRef, Querier: q, Log: log})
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
		case oracle.StateOK:
			fmt.Fprintf(w, "  [ok      ] %s — %d métrica(s)\n", s.Collector, byID[s.Collector])
		case oracle.StateDisabled:
			fmt.Fprintf(w, "  [desligado] %s — %s\n", s.Collector, s.ErrorMessage)
		default:
			fmt.Fprintf(w, "  [FALHOU  ] %s — %s [%s]\n", s.Collector, s.ErrorMessage, s.ErrorCode)
			if s.ErrorCode == oracle.CodePermissionDenied && code == exitOK {
				code = exitPermission
			} else if code == exitOK {
				code = exitFailure
			}
		}
	}
	return code
}
