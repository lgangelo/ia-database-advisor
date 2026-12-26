package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"advisor/agent/internal/backupjobs"
	"advisor/agent/internal/credentials"
)

const backupUsage = `Uso: advisor-agent backup <comando> [opções]   (Linux)

Acompanha backups feitos por script, como pg_dump e expdp no cron: a plataforma avisa quando o
backup falha ou não roda.

Comandos:
  setup    procura backups no cron, sugere o que acompanhar e mostra a linha nova de cada um
  add      cadastra uma rotina à mão (timer do systemd, outro agendador)
  run      roda o backup e anota se deu certo; é o que vai na frente do comando no cron
  list     mostra as rotinas e o último resultado
  remove   apaga o cadastro de uma rotina

Exemplos:
  sudo /opt/advisor-agent/bin/advisor-agent backup setup
  sudo /opt/advisor-agent/bin/advisor-agent backup add -instance-ref <uuid do app> -name noturno -user postgres -every 24h
  advisor-agent backup run noturno -- /opt/scripts/backup.sh

Vão para a plataforma só o nome da rotina, a data do último sucesso, se a última execução falhou e
de quanto em quanto tempo ela deveria rodar. Comando, saída e caminhos ficam neste servidor.
`

// Trocados nos testes.
var (
	cronRoot   = "/"
	lookupUser = func(name string) (uid, gid int, err error) {
		u, err := user.Lookup(name)
		if err != nil {
			return 0, 0, err
		}
		if uid, err = strconv.Atoi(u.Uid); err != nil {
			return 0, 0, err
		}
		gid, err = strconv.Atoi(u.Gid)
		return uid, gid, err
	}
)

func runBackup(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, backupUsage)
		return exitUsage
	}
	switch args[0] {
	case "run":
		return backupRun(args[1:], stdout, stderr)
	case "setup":
		return backupSetup(args[1:], stdout, stderr)
	case "add":
		return backupAdd(args[1:], stdout, stderr)
	case "list":
		return backupList(stdout, stderr)
	case "remove":
		return backupRemove(args[1:], stdout, stderr)
	case "-h", "-help", "--help", "help":
		fmt.Fprint(stdout, backupUsage)
		return exitOK
	}
	fmt.Fprintf(stderr, "comando desconhecido: backup %s\n\n%s", args[0], backupUsage)
	return exitUsage
}

// backupRun roda o comando do backup e devolve o mesmo código de saída. Nada daqui pode impedir o
// backup: nome errado ou resultado que não grava viram aviso, e o comando roda do mesmo jeito.
func backupRun(args []string, stdout, stderr io.Writer) int {
	name := ""
	if len(args) > 0 && args[0] != "--" {
		name, args = args[0], args[1:]
	}
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	if len(args) == 0 {
		fmt.Fprintln(stderr, "falta o comando do backup: advisor-agent backup run <rotina> -- <comando>")
		return exitUsage
	}
	root := backupjobs.Dir()
	warn := func(err error) {
		if err != nil {
			fmt.Fprintf(stderr, "AVISO: o backup roda normalmente, mas a rotina %q não foi anotada: %v\n", name, err)
		}
	}
	warn(backupjobs.Start(root, name, time.Now()))
	code := runCommand(args, stdout, stderr)
	warn(backupjobs.Finish(root, name, time.Now(), code))
	return code
}

// runCommand repassa entrada, saída e sinais. Códigos como os do shell: 127 não achou, 126 não
// conseguiu executar, 128+n morto pelo sinal n.
func runCommand(args []string, stdout, stderr io.Writer) int {
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, stdout, stderr
	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(sigs)
	if err := cmd.Start(); err != nil {
		fmt.Fprintln(stderr, err)
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return 127
		}
		return 126
	}
	done := make(chan struct{})
	go func() {
		for {
			select {
			case s := <-sigs:
				_ = cmd.Process.Signal(s)
			case <-done:
				return
			}
		}
	}()
	err := cmd.Wait()
	close(done)
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return exit.ExitCode()
}

// needRoot confere sistema e privilégio dos comandos que cadastram.
func needRoot(stderr io.Writer) bool {
	if setupGOOS() != "linux" {
		fmt.Fprintln(stderr, "o acompanhamento de backup por script é só para Linux por enquanto")
		return false
	}
	if setupEUID() != 0 {
		fmt.Fprintln(stderr, "rode com sudo: o cadastro precisa ler o cron de todos os usuários (o serviço do agente continua sem privilégio)")
		return false
	}
	return true
}

// backupBanks lista os bancos cadastrados que usam rotina de backup por script.
func backupBanks(cfgPath string, stderr io.Writer) ([]credentials.Entry, bool) {
	store, ok := openStore(cfgPath, stderr)
	if !ok {
		return nil, false
	}
	all, err := store.List()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, false
	}
	var out []credentials.Entry
	for _, e := range all {
		if e.Engine == "postgresql" || e.Engine == "oracle" {
			out = append(out, e)
		}
	}
	if len(out) == 0 {
		fmt.Fprintln(stderr, "nenhum banco PostgreSQL ou Oracle cadastrado neste agente (o backup do SQL Server é lido do próprio banco); cadastre um com db setup ou db add")
		return nil, false
	}
	return out, true
}

func agentPath() string {
	p, err := os.Executable()
	if err != nil {
		return "/opt/advisor-agent/bin/advisor-agent"
	}
	if real, err := filepath.EvalSymlinks(p); err == nil {
		return real
	}
	return p
}

func backupSetup(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("setup", stderr)
	fs.Init("advisor-agent backup setup", fs.ErrorHandling())
	yes := fs.Bool("yes", false, "cadastra tudo o que achar, sem perguntar (pula o que tiver dúvida)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if !needRoot(stderr) {
		return exitUsage
	}
	banks, ok := backupBanks(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	root := backupjobs.Dir()
	used := map[string]bool{}
	current, err := backupjobs.Read(root, time.Now())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	for _, r := range current {
		used[r.Job.Name] = true
	}

	found := backupjobs.DiscoverCron(cronRoot)
	fmt.Fprintf(stdout, "Backups encontrados no cron: %d\n", len(found))
	type change struct {
		f    backupjobs.Found
		name string
	}
	var changes []change
	for i, f := range found {
		// O comando aparece só aqui, para quem já é root neste servidor.
		fmt.Fprintf(stdout, "\n%d) %s, como %s (%s)\n   %s\n", i+1, f.Schedule, f.User, f.File, f.Command)
		if f.Tracked {
			fmt.Fprintln(stdout, "   já acompanhado")
			continue
		}
		uid, gid, err := lookupUser(f.User)
		if err != nil {
			fmt.Fprintf(stdout, "   pulado: usuário %s não existe neste servidor\n", f.User)
			continue
		}
		bank, ok := pickBank(banks, f.Engine, *yes, stdout)
		if !ok {
			fmt.Fprintln(stdout, "   pulado")
			continue
		}
		name := backupjobs.SuggestName(f.Command, used)
		if name == "" {
			fmt.Fprintln(stdout, "   pulado: nomes parecidos demais; use backup add")
			continue
		}
		fmt.Fprintf(stdout, "   banco %q, rotina %s, esperada a cada %s\n", bank.Name, name, every(f.Interval))
		if !*yes {
			fmt.Fprint(stdout, "   Acompanhar? [s/N] ")
			ans, _ := readLine(stdinFile)
			fmt.Fprintln(stdout)
			if a := strings.ToLower(strings.TrimSpace(ans)); a != "s" && a != "sim" && a != "y" && a != "yes" {
				continue
			}
		}
		j := backupjobs.Job{Name: name, InstanceRef: bank.InstanceRef, IntervalSeconds: int64(f.Interval.Seconds()),
			RegisteredAt: time.Now().UTC(), UID: uid}
		if err := backupjobs.Add(root, j, gid); err != nil {
			fmt.Fprintln(stderr, "   não cadastrada:", err)
			return exitFailure
		}
		used[name] = true
		changes = append(changes, change{f, name})
	}
	if len(found) == 0 {
		fmt.Fprintln(stdout, "Backup por timer do systemd, em /etc/cron.daily ou em outro agendador não aparece aqui: use backup add.")
	}
	if len(changes) == 0 {
		return exitOK
	}
	fmt.Fprintln(stdout, "\nFalta um passo: trocar o comando no cron. Este comando não altera o seu cron. Mantenha o horário e troque só o final da linha:")
	bin := agentPath()
	for _, c := range changes {
		edit := "sudo crontab -e -u " + c.f.User
		if strings.HasPrefix(c.f.File, filepath.Join(cronRoot, "etc")) {
			edit = "edite " + c.f.File
		}
		fmt.Fprintf(stdout, "\n%s (%s)\n  %s\n", c.name, edit, backupjobs.Wrap(bin, c.name, c.f.Command))
	}
	fmt.Fprintln(stdout, "\nO backup continua rodando igual, com o mesmo código de saída. Se a rotina não der sinal no prazo, a plataforma avisa.")
	return exitOK
}

// pickBank escolhe o banco da rotina: sozinho quando só há um possível; senão, pergunta.
func pickBank(banks []credentials.Entry, engine string, yes bool, stdout io.Writer) (credentials.Entry, bool) {
	var options []credentials.Entry
	for _, b := range banks {
		if engine == "" || b.Engine == engine {
			options = append(options, b)
		}
	}
	if len(options) == 1 {
		return options[0], true
	}
	if len(options) == 0 {
		fmt.Fprintf(stdout, "   parece ser de %s, e nenhum está cadastrado neste agente\n", engine)
		return credentials.Entry{}, false
	}
	if yes {
		fmt.Fprintln(stdout, "   há mais de um banco possível; rode sem -yes para escolher")
		return credentials.Entry{}, false
	}
	fmt.Fprintln(stdout, "   de qual banco?")
	for i, b := range options {
		fmt.Fprintf(stdout, "     %d  %s (%s)\n", i+1, b.Name, b.Engine)
	}
	fmt.Fprint(stdout, "   Número (Enter pula): ")
	ans, _ := readLine(stdinFile)
	fmt.Fprintln(stdout)
	n, err := strconv.Atoi(strings.TrimSpace(ans))
	if err != nil || n < 1 || n > len(options) {
		return credentials.Entry{}, false
	}
	return options[n-1], true
}

// every escreve o intervalo sem os "0m0s" do time.Duration.
func every(d time.Duration) string {
	const day = 24 * time.Hour
	switch {
	case d >= day && d%day == 0:
		return strconv.Itoa(int(d/day)) + " dia(s)"
	case d >= time.Hour && d%time.Hour == 0:
		return strconv.Itoa(int(d/time.Hour)) + " h"
	}
	return strconv.Itoa(int(d/time.Minute)) + " min"
}

func backupAdd(args []string, stdout, stderr io.Writer) int {
	fs, cfgPath := newFlags("add", stderr)
	fs.Init("advisor-agent backup add", fs.ErrorHandling())
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado neste agente")
	name := fs.String("name", "", "nome da rotina (ex.: noturno)")
	who := fs.String("user", "", "usuário do sistema que roda o backup (ex.: postgres)")
	interval := fs.Duration("every", 24*time.Hour, "maior espera normal entre duas execuções (ex.: 24h, 168h)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if *ref == "" || *name == "" || *who == "" {
		fmt.Fprintln(stderr, "informe -instance-ref, -name e -user")
		return exitUsage
	}
	if !needRoot(stderr) {
		return exitUsage
	}
	banks, ok := backupBanks(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	known := false
	for _, b := range banks {
		known = known || b.InstanceRef == *ref
	}
	if !known {
		fmt.Fprintf(stderr, "o banco %q não é um PostgreSQL ou Oracle cadastrado neste agente (veja db list)\n", *ref)
		return exitUsage
	}
	uid, gid, err := lookupUser(*who)
	if err != nil {
		fmt.Fprintln(stderr, "usuário do sistema:", err)
		return exitUsage
	}
	j := backupjobs.Job{Name: *name, InstanceRef: *ref, IntervalSeconds: int64(interval.Seconds()), RegisteredAt: time.Now().UTC(), UID: uid}
	if err := backupjobs.Add(backupjobs.Dir(), j, gid); err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	fmt.Fprintf(stdout, "Rotina %s cadastrada. No agendador, ponha isto na frente do comando do backup:\n  %s backup run %s -- \n", *name, agentPath(), *name)
	return exitOK
}

func backupList(stdout, stderr io.Writer) int {
	rs, err := backupjobs.Read(backupjobs.Dir(), time.Now())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if len(rs) == 0 {
		fmt.Fprintln(stdout, "Nenhuma rotina de backup cadastrada (sudo /opt/advisor-agent/bin/advisor-agent backup setup).")
		return exitOK
	}
	const layout = "2006-01-02 15:04"
	for _, r := range rs {
		last := "nunca rodou com o acompanhamento"
		if !r.State.FinishedAt.IsZero() {
			last = fmt.Sprintf("última execução %s, código de saída %d", r.State.FinishedAt.Local().Format(layout), r.State.ExitCode)
		}
		if !r.State.LastSuccessAt.IsZero() && r.State.ExitCode != 0 {
			last += ", último sucesso " + r.State.LastSuccessAt.Local().Format(layout)
		}
		fmt.Fprintf(stdout, "%s  banco %s  a cada %s  %s\n", r.Job.Name, r.Job.InstanceRef, every(r.Job.Interval()), last)
	}
	return exitOK
}

func backupRemove(args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintln(stderr, "uso: sudo /opt/advisor-agent/bin/advisor-agent backup remove <rotina>")
		return exitUsage
	}
	if !needRoot(stderr) {
		return exitUsage
	}
	removed, err := backupjobs.Remove(backupjobs.Dir(), args[0])
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if !removed {
		fmt.Fprintf(stderr, "rotina %q não cadastrada\n", args[0])
		return exitUsage
	}
	fmt.Fprintf(stdout, "Rotina %s removida. O backup continua rodando; tire \"backup run %s --\" da linha do cron quando puder.\n", args[0], args[0])
	return exitOK
}
