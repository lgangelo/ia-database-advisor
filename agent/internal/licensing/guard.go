// Package licensing implementa a guarda de licenciamento (E09-24, D-02): nenhum script do
// agente pode referenciar objeto de recurso pago das engines (ex.: Oracle Diagnostics/Tuning
// Packs). A lista negada fica em agent/scripts/licensing/denylist.txt.
//
// Regras de varredura:
//   - em arquivos .sql, comentários (-- e /* */) são ignorados; literais de texto NÃO são,
//     porque SQL dinâmico ('SELECT ... FROM dba_hist_...') também usaria o pack;
//   - nos demais arquivos (Go, PowerShell, shell), tudo é varrido, inclusive comentários:
//     é mais seguro escrever o comentário sem o nome do objeto do que abrir uma brecha;
//   - a comparação ignora maiúsculas/minúsculas e respeita fronteiras de identificador
//     (V$SQL não casa com V$SQLAREA; GV$ precisa de regra própria);
//   - a engine de cada arquivo é deduzida do caminho (…/oracle/…, …/sqlserver/…,
//     …/postgres/…); arquivo sem engine no caminho é varrido com todas as regras.
package licensing

import (
	"bufio"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Engines reconhecidas na lista e nos caminhos.
var Engines = []string{"oracle", "sqlserver", "postgres"}

// Rule é uma linha da lista negada.
type Rule struct {
	Engine  string // oracle, sqlserver, postgres ou "*"
	Pattern string // objeto em maiúsculas; "*" no fim = prefixo
	Reason  string // comentário da linha (pack/edição)
	re      *regexp.Regexp
}

// Finding é uma referência proibida encontrada.
type Finding struct {
	File   string
	Line   int
	Object string // trecho encontrado
	Rule   Rule
}

func (f Finding) String() string {
	return fmt.Sprintf("%s:%d: %s (lista negada: %s %s — %s)", f.File, f.Line, f.Object, f.Rule.Engine, f.Rule.Pattern, f.Rule.Reason)
}

// identChars: caracteres que podem compor um identificador Oracle/SQL Server.
const identChars = `A-Z0-9_$#`

// ParseDenylist lê a lista. Formato por linha: "<engine> <OBJETO>  # motivo".
// Linhas vazias e iniciadas por # são ignoradas.
func ParseDenylist(r io.Reader) ([]Rule, error) {
	var rules []Rule
	sc := bufio.NewScanner(r)
	n := 0
	for sc.Scan() {
		n++
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		reason := ""
		if i := strings.Index(line, "#"); i >= 0 {
			reason = strings.TrimSpace(line[i+1:])
			line = strings.TrimSpace(line[:i])
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			return nil, fmt.Errorf("denylist linha %d: use \"<engine> <OBJETO>  # motivo\"", n)
		}
		engine := strings.ToLower(fields[0])
		if engine != "*" && !contains(Engines, engine) {
			return nil, fmt.Errorf("denylist linha %d: engine %q desconhecida", n, fields[0])
		}
		if reason == "" {
			return nil, fmt.Errorf("denylist linha %d: informe o motivo (pack/edição) após #", n)
		}
		pat := strings.ToUpper(fields[1])
		body := pat
		prefix := strings.HasSuffix(pat, "*")
		if prefix {
			body = strings.TrimSuffix(pat, "*")
		}
		if body == "" || strings.ContainsAny(body, "*") {
			return nil, fmt.Errorf("denylist linha %d: objeto inválido %q (\"*\" só no fim)", n, fields[1])
		}
		expr := `(?:^|[^` + identChars + `])(` + regexp.QuoteMeta(body)
		if prefix {
			expr += `[` + identChars + `]*`
		}
		expr += `)(?:[^` + identChars + `]|$)`
		rules = append(rules, Rule{Engine: engine, Pattern: pat, Reason: reason, re: regexp.MustCompile(expr)})
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if len(rules) == 0 {
		return nil, fmt.Errorf("denylist vazia")
	}
	return rules, nil
}

// LoadDenylist lê a lista de um arquivo.
func LoadDenylist(path string) ([]Rule, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return ParseDenylist(f)
}

// ScanText varre um conteúdo. name decide a engine (pelo caminho) e se é SQL (pela extensão).
func ScanText(name, content string, rules []Rule) []Finding {
	if strings.EqualFold(filepath.Ext(name), ".sql") {
		content = StripSQLComments(content)
	}
	engine := engineOf(name)
	var out []Finding
	for i, line := range strings.Split(strings.ToUpper(content), "\n") {
		for _, r := range rules {
			if r.Engine != "*" && engine != "" && r.Engine != engine {
				continue
			}
			for _, m := range r.re.FindAllStringSubmatch(line, -1) {
				out = append(out, Finding{File: name, Line: i + 1, Object: m[1], Rule: r})
			}
		}
	}
	return out
}

// Scan varre recursivamente os diretórios indicados (os inexistentes são ignorados),
// pulando os caminhos em skip (comparados após filepath.Clean).
func Scan(roots []string, skip []string, rules []Rule) ([]Finding, int, error) {
	skipSet := map[string]bool{}
	for _, s := range skip {
		skipSet[filepath.Clean(s)] = true
	}
	var out []Finding
	files := 0
	for _, root := range roots {
		if _, err := os.Stat(root); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if skipSet[filepath.Clean(p)] {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() || !scannable(p) {
				return nil
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			files++
			out = append(out, ScanText(filepath.ToSlash(p), string(b), rules)...)
			return nil
		})
		if err != nil {
			return nil, files, err
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		return out[i].Line < out[j].Line
	})
	return out, files, nil
}

// scannable: extensões de script/código que o agente executa ou embute.
func scannable(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".sql", ".go", ".ps1", ".psm1", ".sh", ".bash", ".txt", ".tmpl", ".json", ".yaml", ".yml":
		return true
	}
	return false
}

func engineOf(name string) string {
	for _, part := range strings.Split(filepath.ToSlash(strings.ToLower(name)), "/") {
		if contains(Engines, part) {
			return part
		}
	}
	return ""
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// StripSQLComments troca comentários SQL (-- e /* */) por espaços, preservando quebras de
// linha (para o número da linha continuar certo) e o conteúdo de literais '...' e "...".
func StripSQLComments(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	const (
		code = iota
		single
		double
		line
		block
	)
	state := code
	for i := 0; i < len(s); i++ {
		c := s[i]
		next := byte(0)
		if i+1 < len(s) {
			next = s[i+1]
		}
		switch state {
		case code:
			switch {
			case c == '\'':
				state = single
			case c == '"':
				state = double
			case c == '-' && next == '-':
				state = line
				b.WriteString("  ")
				i++
				continue
			case c == '/' && next == '*':
				state = block
				b.WriteString("  ")
				i++
				continue
			}
			b.WriteByte(c)
		case single, double:
			if (state == single && c == '\'') || (state == double && c == '"') {
				state = code
			}
			b.WriteByte(c)
		case line:
			if c == '\n' {
				state = code
				b.WriteByte('\n')
			} else {
				b.WriteByte(' ')
			}
		case block:
			if c == '*' && next == '/' {
				state = code
				b.WriteString("  ")
				i++
				continue
			}
			if c == '\n' {
				b.WriteByte('\n')
			} else {
				b.WriteByte(' ')
			}
		}
	}
	return b.String()
}
