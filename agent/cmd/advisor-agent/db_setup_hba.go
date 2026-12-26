package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"advisor/agent/internal/dbsetup"
)

// Trocados nos testes.
var (
	// ownerShell roda um script fixo do sh como o dono do servidor. O pg_hba.conf fica em diretório
	// do postgres: mexer nele como root deixaria esse usuário apontar o root para outro arquivo.
	ownerShell = ownerShellOS
	hbaWait    = 500 * time.Millisecond
)

const (
	hbaRead  = `cat -- "$1"`
	hbaWrite = `cat > "$1"`
	hbaSave  = `set -eu; umask 077; test ! -e "$2"; cp -p -- "$1" "$2"; cat > "$1"`

	hbaState = `SELECT concat_ws('|', 'hba', encode(sha256(pg_catalog.pg_read_binary_file(current_setting('hba_file'))), 'hex'),
  (SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL), current_setting('hba_file'));
`

	hbaReload = "SELECT pg_catalog.pg_reload_conf();\n"
)

// hbaChange é a liberação do login do agente no pg_hba.conf, com o que é preciso para desfazer.
type hbaChange struct {
	srv           dbsetup.Server
	file, backup  string
	before, after string
}

// planHBA lê o arquivo e calcula a mudança, sem alterar nada.
func planHBA(ctx context.Context, srv dbsetup.Server, role string, now time.Time) (*hbaChange, error) {
	if role == "all" { // palavra reservada do pg_hba.conf: liberaria todo mundo
		return nil, errors.New("o nome do papel é reservado no pg_hba.conf")
	}
	sum, bad, file, err := readHBAState(ctx, srv)
	if err != nil {
		return nil, err
	}
	if bad != "0" {
		return nil, errors.New("o arquivo já tem linhas com erro")
	}
	if !path.IsAbs(file) {
		return nil, errors.New("caminho do arquivo desconhecido")
	}
	before, err := ownerShell(ctx, srv, hbaRead, "", file)
	if err != nil {
		return nil, err
	}
	// PostgreSQL em contêiner com o socket montado aqui: o caminho seria o de outro arquivo.
	if fmt.Sprintf("%x", sha256.Sum256([]byte(before))) != sum {
		return nil, errors.New("o arquivo deste servidor não é o que o PostgreSQL usa")
	}
	after, err := dbsetup.AddHBARule(before, dbsetup.HBARule(role))
	if err != nil {
		return nil, err
	}
	return &hbaChange{srv: srv, file: file, backup: file + ".advisor-" + now.UTC().Format("20060102T150405Z"),
		before: before, after: after}, nil
}

func readHBAState(ctx context.Context, srv dbsetup.Server) (sum, bad, file string, err error) {
	out, err := runAsOwner(ctx, srv, hbaState)
	if err != nil {
		return "", "", "", fmt.Errorf("%w %s", err, strings.TrimSpace(out))
	}
	for _, l := range strings.Split(out, "\n") {
		if f := strings.SplitN(strings.TrimRight(l, "\r"), "|", 4); len(f) == 4 && f[0] == "hba" {
			return f[1], f[2], f[3], nil
		}
	}
	return "", "", "", errors.New("resposta inesperada do psql")
}

// apply guarda uma cópia, grava e recarrega. Com erro, o arquivo já voltou ao que era.
func (h *hbaChange) apply(ctx context.Context) error {
	now, err := ownerShell(ctx, h.srv, hbaRead, "", h.file)
	if err != nil {
		return err
	}
	if now != h.before {
		return errors.New("o arquivo mudou enquanto a confirmação era esperada; rode o comando de novo")
	}
	if _, err := ownerShell(ctx, h.srv, hbaSave, h.after, h.file, h.backup); err != nil {
		return errors.Join(err, h.restore())
	}
	// O próprio PostgreSQL confere o arquivo antes de ele valer.
	_, bad, _, err := readHBAState(ctx, h.srv)
	if err == nil && bad != "0" {
		err = errors.New("o PostgreSQL apontou erro na linha nova")
	}
	if err == nil {
		_, err = runAsOwner(ctx, h.srv, hbaReload)
	}
	if err != nil {
		return errors.Join(err, h.restore())
	}
	return nil
}

// restore devolve o conteúdo de antes e recarrega.
func (h *hbaChange) restore() error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if now, err := ownerShell(ctx, h.srv, hbaRead, "", h.file); err == nil && now == h.before {
		return nil
	}
	if _, err := ownerShell(ctx, h.srv, hbaWrite, h.before, h.file); err != nil {
		return fmt.Errorf("não consegui devolver o %s; a cópia está em %s: %w", h.file, h.backup, err)
	}
	if out, err := runAsOwner(ctx, h.srv, hbaReload); err != nil {
		return fmt.Errorf("arquivo devolvido, mas não consegui recarregar: %w %s", err, strings.TrimSpace(out))
	}
	return nil
}

// undo desfaz depois de aplicado, só se ninguém mexeu no arquivo nesse meio-tempo.
func (h *hbaChange) undo(stdout io.Writer) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	now, err := ownerShell(ctx, h.srv, hbaRead, "", h.file)
	if err == nil && now != h.after {
		err = errors.New("o arquivo foi alterado por outra pessoa")
	}
	if err == nil {
		err = h.restore()
	}
	if err != nil {
		fmt.Fprintf(stdout, "ATENÇÃO: não desfiz a mudança no %s: %v\nTire à mão a linha do AI Database Advisor.\n", h.file, err)
		return
	}
	fmt.Fprintf(stdout, "O %s voltou ao que era.\n", h.file)
}

// offerHBA explica a mudança, pede o sim (allow já é o sim) e aplica. nil: nada mudou.
func offerHBA(srv dbsetup.Server, role string, allow, yes bool, stdout io.Writer) *hbaChange {
	if yes && !allow {
		fmt.Fprintln(stdout, "Para o db setup acrescentar essa linha com -yes, junte -allow-pg-hba.")
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	h, err := planHBA(ctx, srv, role, time.Now())
	cancel()
	if err != nil {
		fmt.Fprintf(stdout, "Não dá para o db setup acrescentar a linha: %v.\n", err)
		return nil
	}
	fmt.Fprintf(stdout, `
Posso acrescentar essa linha agora:
  arquivo: %s
  cópia de segurança: %s
  posição: antes das outras regras de rede, porque vale a primeira que combina.
Ela só vale para %s, no banco postgres, vindo deste servidor. Depois a configuração é recarregada,
sem reiniciar o PostgreSQL; outras mudanças já salvas e ainda não recarregadas passam a valer também.
Se algo falhar, o arquivo volta ao que era.
`, h.file, h.backup, role)
	if !allow && !confirm(stdout, "Acrescentar a linha? [s/N] ") {
		return nil
	}
	ctx, cancel = context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := h.apply(ctx); err != nil {
		fmt.Fprintf(stdout, "Não consegui ajustar o pg_hba.conf: %v\n", err)
		return nil
	}
	fmt.Fprintln(stdout, "Linha acrescentada e configuração recarregada.")
	return h
}

// retryLogin espera o PostgreSQL aplicar a recarga, que não é imediata.
func retryLogin(login func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var err error
	for i := 0; i < 10; i++ {
		time.Sleep(hbaWait)
		if err = login(ctx); err == nil {
			return nil
		}
	}
	return err
}

func confirm(stdout io.Writer, question string) bool {
	fmt.Fprint(stdout, question)
	ans, _ := readLine(stdinFile)
	fmt.Fprintln(stdout)
	switch strings.ToLower(strings.TrimSpace(ans)) {
	case "s", "sim", "y", "yes":
		return true
	}
	return false
}
