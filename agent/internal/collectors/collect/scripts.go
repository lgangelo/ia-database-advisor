package collect

import (
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strconv"
	"strings"
)

// Escopo de um script de coleta.
const (
	ScopeInstance = "instancia" // roda uma vez por instância
	ScopeDatabase = "banco"     // roda no contexto de cada banco elegível
)

// Script é um script de coleta com o cabeçalho já lido.
//
// Cabeçalho obrigatório (comentários no topo do arquivo):
//
//	-- coletor: <engine>.<nome>
//	-- versao_minima: 14.0 (SQL Server) ou 15 (PostgreSQL)
//	-- escopo: instancia | banco
//	-- permissoes: ...
//	-- descricao: ...
type Script struct {
	File       string // ex.: sqlserver/sessions.sql
	Collector  string // ex.: sqlserver.sessions
	MinMajor   int
	MinMinor   int
	Scope      string
	Permission string
	Text       string
}

// Supports diz se o script roda na versão informada.
func (s Script) Supports(major, minor int) bool {
	return major > s.MinMajor || (major == s.MinMajor && minor >= s.MinMinor)
}

// LoadScripts lê os scripts de dir (ex.: "postgresql"), indexados pelo coletor. Todo coletor
// precisa começar com "<engine>.".
func LoadScripts(fsys fs.FS, dir, engine string) (map[string]Script, error) {
	entries, err := fs.ReadDir(fsys, dir)
	if err != nil {
		return nil, err
	}
	out := map[string]Script{}
	for _, e := range entries {
		if e.IsDir() || path.Ext(e.Name()) != ".sql" {
			continue
		}
		file := path.Join(dir, e.Name())
		b, err := fs.ReadFile(fsys, file)
		if err != nil {
			return nil, err
		}
		s, err := ParseScript(file, string(b), engine)
		if err != nil {
			return nil, err
		}
		if _, dup := out[s.Collector]; dup {
			return nil, fmt.Errorf("%s: coletor %s declarado em mais de um script", file, s.Collector)
		}
		out[s.Collector] = s
	}
	return out, nil
}

// ParseScript lê o cabeçalho de um script de coleta da engine informada.
func ParseScript(file, text, engine string) (Script, error) {
	s := Script{File: file, Text: text}
	fields := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "--") {
			break // o cabeçalho acaba na primeira linha que não é comentário
		}
		body := strings.TrimSpace(strings.TrimPrefix(line, "--"))
		k, v, ok := strings.Cut(body, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		if _, seen := fields[k]; !seen {
			fields[k] = strings.TrimSpace(v)
		}
	}
	for _, k := range []string{"coletor", "versao_minima", "escopo", "permissoes", "descricao"} {
		if fields[k] == "" {
			return s, fmt.Errorf("%s: cabeçalho sem \"-- %s:\"", file, k)
		}
	}
	s.Collector = fields["coletor"]
	if !strings.HasPrefix(s.Collector, engine+".") {
		return s, fmt.Errorf("%s: coletor deve começar com %s.", file, engine)
	}
	maj, min, ok := strings.Cut(fields["versao_minima"], ".")
	var err1, err2 error
	s.MinMajor, err1 = strconv.Atoi(maj)
	if ok {
		s.MinMinor, err2 = strconv.Atoi(min)
	}
	if err1 != nil || err2 != nil || s.MinMajor < 9 {
		return s, fmt.Errorf("%s: versao_minima inválida %q", file, fields["versao_minima"])
	}
	s.Scope = fields["escopo"]
	if s.Scope != ScopeInstance && s.Scope != ScopeDatabase {
		return s, fmt.Errorf("%s: escopo inválido %q (instancia ou banco)", file, s.Scope)
	}
	s.Permission = fields["permissoes"]
	return s, nil
}

// GrantScript é o script de criação do usuário de monitoramento de uma versão.
type GrantScript struct {
	File  string
	Major int
	Text  string
}

// GrantScripts devolve os scripts de dir (ex.: "grants/postgresql"), em ordem de versão.
// Cada um declara "-- versao: N" no cabeçalho.
func GrantScripts(fsys fs.FS, dir string) ([]GrantScript, error) {
	entries, err := fs.ReadDir(fsys, dir)
	if err != nil {
		return nil, err
	}
	var out []GrantScript
	for _, e := range entries {
		file := path.Join(dir, e.Name())
		b, err := fs.ReadFile(fsys, file)
		if err != nil {
			return nil, err
		}
		g := GrantScript{File: file, Text: string(b)}
		for _, line := range strings.Split(g.Text, "\n") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(line), "-- versao:"); ok {
				g.Major, err = strconv.Atoi(strings.TrimSpace(v))
				if err != nil {
					return nil, fmt.Errorf("%s: \"-- versao:\" inválida", file)
				}
			}
		}
		if g.Major == 0 {
			return nil, fmt.Errorf("%s: cabeçalho sem \"-- versao:\"", file)
		}
		out = append(out, g)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Major < out[j].Major })
	return out, nil
}

// GrantScriptFor escolhe o script da versão principal; para versão mais nova que todas, o mais
// novo. Versão mais antiga que todas é erro.
func GrantScriptFor(all []GrantScript, major int) (GrantScript, error) {
	for _, g := range all {
		if g.Major == major {
			return g, nil
		}
	}
	if len(all) > 0 && major > all[len(all)-1].Major {
		return all[len(all)-1], nil
	}
	return GrantScript{}, fmt.Errorf("sem script de usuário de monitoramento para a versão %d", major)
}
