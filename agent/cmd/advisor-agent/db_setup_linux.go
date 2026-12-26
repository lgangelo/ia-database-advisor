package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"syscall"

	"advisor/agent/internal/dbsetup"
)

const goos = "linux"

// psqlPath acha o psql: PATH (o sudo usa secure_path), depois os diretórios dos pacotes PGDG
// (RHEL) e do Debian/Ubuntu, do mais novo para o mais velho.
func psqlPath() (string, error) {
	if p, err := exec.LookPath("psql"); err == nil {
		return p, nil
	}
	var c []string
	for _, g := range []string{"/usr/pgsql-*/bin/psql", "/usr/lib/postgresql/*/bin/psql"} {
		m, _ := filepath.Glob(g)
		c = append(c, m...)
	}
	sort.Sort(sort.Reverse(sort.StringSlice(c)))
	if len(c) > 0 {
		return c[0], nil
	}
	return "", errors.New("psql não encontrado (instale o cliente do PostgreSQL)")
}

func runAsOwnerOS(ctx context.Context, srv dbsetup.Server, stdin string) (string, error) {
	psql, err := psqlPath()
	if err != nil {
		return "", err
	}
	args := []string{"-X", "-q", "-A", "-t", "-w", "-v", "ON_ERROR_STOP=1",
		"-h", srv.SocketDir, "-p", strconv.Itoa(srv.Port), "-d", "postgres", "-f", "-"}
	if srv.AdminUser != "" {
		args = append(args, "-U", srv.AdminUser)
	}
	cmd := exec.CommandContext(ctx, psql, args...)
	cmd.Dir = "/"
	// Ambiente mínimo: nada de PGPASSWORD, PGHOST ou .psqlrc herdados de quem rodou o sudo.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/", "LC_ALL=C.UTF-8", "PGAPPNAME=advisor-agent-setup"}
	if !srv.AdminPassword.Empty() {
		// Pelo ambiente, que só o root e o dono do servidor leem; nunca nos argumentos.
		cmd.Env = append(cmd.Env, "PGPASSWORD="+srv.AdminPassword.Reveal())
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
		Uid: uint32(srv.OwnerUID), Gid: uint32(srv.OwnerGID), Groups: []uint32{}}}
	cmd.Stdin = bytes.NewBufferString(stdin)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = cmd.Run()
	return out.String(), err
}

func ownerShellOS(ctx context.Context, srv dbsetup.Server, script, stdin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "/bin/sh", append([]string{"-c", script, "sh"}, args...)...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/", "LC_ALL=C.UTF-8"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
		Uid: uint32(srv.OwnerUID), Gid: uint32(srv.OwnerGID), Groups: []uint32{}}}
	cmd.Stdin = bytes.NewBufferString(stdin)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%w %s", err, bytes.TrimSpace(errb.Bytes()))
	}
	return out.String(), nil
}

// elevatedOS só interessa no Windows; aqui vale o usuário root.
func elevatedOS() bool { return false }

func restartAgentOS() error {
	out, err := exec.Command("systemctl", "restart", "advisor-agent").CombinedOutput()
	if err != nil {
		return errors.New(string(bytes.TrimSpace(out)))
	}
	return nil
}
