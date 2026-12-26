package backupjobs

import (
	"io"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Found é uma linha do cron que parece fazer backup.
type Found struct {
	User     string // quem roda
	File     string
	Schedule string
	Command  string
	Engine   string // "postgresql", "oracle" ou "" (não deu para saber)
	Interval time.Duration
	Tracked  bool // já tem o "backup run" na frente
}

const (
	maxCronFile   = 256 << 10
	maxScriptFile = 256 << 10
)

var (
	pgToolRe     = regexp.MustCompile(`\b(pg_dump|pg_dumpall|pg_basebackup|pgbackrest|barman|wal-g|pg_probackup)\b`)
	oraToolRe    = regexp.MustCompile(`\b(rman|expdp)\b`)
	backupWordRe = regexp.MustCompile(`(?i)backup|bkp`)
	envLineRe    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*\s*=`)
	trackedRe    = regexp.MustCompile(`advisor-agent["']?\s+backup\s+run\s`)
	absPathRe    = regexp.MustCompile(`(?:^|[\s"'=;&|(])(/[^\s"';&|()<>]+)`)
	notNameRe    = regexp.MustCompile(`[^a-z0-9_-]+`)
)

// Comandos que só mexem em pasta de backup, sem fazer backup.
var housekeeping = map[string]bool{
	"find": true, "rm": true, "ls": true, "du": true, "tmpwatch": true, "tmpreaper": true, "logrotate": true, "echo": true, "mail": true,
}

// DiscoverCron procura backups nos agendamentos do cron abaixo de root ("/" em produção): o
// /etc/crontab, o /etc/cron.d e as tabelas dos usuários. Só lê. O conteúdo do script chamado é
// olhado para reconhecer a ferramenta (pg_dump, expdp…) e não sai daqui.
func DiscoverCron(root string) []Found {
	var out []Found
	system := []string{filepath.Join(root, "etc/crontab")}
	more, _ := filepath.Glob(filepath.Join(root, "etc/cron.d/*"))
	sort.Strings(more)
	for _, f := range append(system, more...) {
		out = append(out, scan(root, f, "")...)
	}
	for _, dir := range []string{"var/spool/cron", "var/spool/cron/crontabs"} {
		files, _ := filepath.Glob(filepath.Join(root, dir, "*"))
		sort.Strings(files)
		for _, f := range files {
			out = append(out, scan(root, f, filepath.Base(f))...)
		}
	}
	return out
}

func readSmall(name string, limit int64) (string, bool) {
	f, err := openNoFollow(name)
	if err != nil {
		return "", false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > limit {
		return "", false
	}
	b, err := io.ReadAll(io.LimitReader(f, limit))
	return string(b), err == nil
}

// scan lê uma tabela. user vazio = tabela do sistema, que traz o usuário na própria linha.
func scan(root, file, user string) []Found {
	text, ok := readSmall(file, maxCronFile)
	if !ok {
		return nil
	}
	var out []Found
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || envLineRe.MatchString(line) {
			continue
		}
		n := 5
		if strings.HasPrefix(line, "@") {
			n = 1
		}
		who := user
		if user == "" {
			n++
		}
		fields, command := cut(line, n)
		if command == "" {
			continue
		}
		if user == "" {
			who = fields[n-1]
			fields = fields[:n-1]
		}
		engine, isBackup := classify(root, command)
		if !isBackup {
			continue
		}
		schedule := strings.Join(fields, " ")
		gap, err := MaxGap(schedule)
		if err != nil { // @reboot ou horário fora do padrão: sem intervalo, não há atraso a medir
			continue
		}
		out = append(out, Found{User: who, File: file, Schedule: schedule, Command: command, Engine: engine,
			Interval: gap, Tracked: trackedRe.MatchString(command)})
	}
	return out
}

// cut separa os n primeiros campos do resto, que fica como está.
func cut(line string, n int) ([]string, string) {
	var fields []string
	for len(fields) < n {
		line = strings.TrimLeft(line, " \t")
		i := strings.IndexAny(line, " \t")
		if i < 0 {
			return fields, ""
		}
		fields = append(fields, line[:i])
		line = line[i:]
	}
	return fields, strings.TrimSpace(line)
}

func classify(root, command string) (engine string, isBackup bool) {
	if e := engineOf(command); e != "" {
		return e, true
	}
	first, _, _ := strings.Cut(command, " ")
	if housekeeping[path.Base(first)] {
		return "", false
	}
	for _, m := range absPathRe.FindAllStringSubmatch(command, 4) {
		if text, ok := readSmall(filepath.Join(root, m[1]), maxScriptFile); ok {
			if e := engineOf(text); e != "" {
				return e, true
			}
		}
	}
	return "", backupWordRe.MatchString(command)
}

func engineOf(s string) string {
	switch {
	case pgToolRe.MatchString(s):
		return "postgresql"
	case oraToolRe.MatchString(s):
		return "oracle"
	}
	return ""
}

// SuggestName tira um nome de rotina do comando, sem repetir os já usados.
func SuggestName(command string, used map[string]bool) string {
	base := ""
	for _, w := range strings.Fields(command) {
		// Opção, variável ou endereço pode trazer senha, e o nome da rotina sai do servidor.
		if strings.HasPrefix(w, "-") || strings.ContainsAny(w, "=@:") {
			continue
		}
		b := path.Base(strings.Trim(w, `"'`))
		if backupWordRe.MatchString(b) || engineOf(b) != "" || strings.HasSuffix(b, ".sh") {
			base = strings.TrimSuffix(b, path.Ext(b))
			break
		}
	}
	base = strings.Trim(notNameRe.ReplaceAllString(strings.ToLower(base), "-"), "-_")
	if len(base) > 36 {
		base = strings.TrimRight(base[:36], "-_")
	}
	if base == "" {
		base = "backup"
	}
	name := base
	for i := 2; used[name]; i++ {
		name = base + "-" + string(rune('0'+i%10))
		if i > 9 {
			return ""
		}
	}
	return name
}

var shellWords = map[string]bool{
	"cd": true, ".": true, "source": true, "export": true, "umask": true, "ulimit": true, "set": true, "eval": true, "test": true, "[": true,
	"[[": true, "if": true, "for": true, "while": true, "until": true, "case": true, "{": true, "!": true, "command": true, "exec": true,
}

// simple diz se o comando é um só, com no máximo redirecionamento: basta a palavra na frente.
func simple(command string) bool {
	first, _, _ := strings.Cut(command, " ")
	if shellWords[first] || strings.ContainsAny(first, "=(") {
		return false
	}
	var quote rune
	prev := ' '
	for i, r := range command {
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
			}
		case r == '\'' || r == '"':
			quote = r
		case r == ';' || r == '|' || r == '(' || r == '`':
			return false
		case r == '&':
			// 2>&1 e &>arquivo são redirecionamento; && e & no fim, não.
			next := strings.HasPrefix(command[i+1:], ">")
			if prev != '>' && !next {
				return false
			}
		}
		prev = r
	}
	return quote == 0
}

// Wrap devolve o comando com o acompanhamento na frente. Comando composto (pipe, &&, cd…) vai
// inteiro para o bash com pipefail: senão "pg_dump | gzip" esconderia a falha do pg_dump.
func Wrap(bin, name, command string) string {
	prefix := bin + " backup run " + name + " -- "
	if simple(command) {
		return prefix + command
	}
	return prefix + "/bin/bash -o pipefail -c '" + strings.ReplaceAll(command, "'", `'\''`) + "'"
}
