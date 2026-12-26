package sqltext

import (
	"encoding/json"
	"math/rand/v2"
	"os"
	"regexp"
	"strings"
	"testing"
)

const casesFile = "../../../packages/contracts/fixtures/agent/query-text/cases.json"

var engines = []string{SQLServer, PostgreSQL, Oracle}

type sharedCases struct {
	Cases []struct {
		Engine, Note, Raw string
		Clean             *string
	}
	Checks []struct {
		Engine, Note, Text string
		OK                 bool
	}
}

func load(t testing.TB) sharedCases {
	t.Helper()
	b, err := os.ReadFile(casesFile)
	if err != nil {
		t.Fatal(err)
	}
	var c sharedCases
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	if len(c.Cases) < 100 || len(c.Checks) < 40 {
		t.Fatalf("casos de menos: %d e %d", len(c.Cases), len(c.Checks))
	}
	return c
}

func TestSharedCases(t *testing.T) {
	all := load(t)
	for _, c := range all.Cases {
		got, ok := Clean(c.Engine, c.Raw)
		switch {
		case c.Clean == nil && (ok || got != ""):
			t.Errorf("%s: %s: deveria reter, enviou %q", c.Engine, c.Note, got)
		case c.Clean != nil && (!ok || got != *c.Clean):
			t.Errorf("%s: %s:\nesperado %q\nobtido   %q (%v)", c.Engine, c.Note, *c.Clean, got, ok)
		}
	}
	for _, c := range all.Checks {
		if got := Safe(c.Engine, c.Text); got != c.OK {
			t.Errorf("%s: %s: conferência = %v", c.Engine, c.Note, got)
		}
	}
}

func TestLimits(t *testing.T) {
	for _, e := range engines {
		if _, ok := Clean(e, "SELECT '"+strings.Repeat("x", MaxInput)+"' FROM t"); ok {
			t.Errorf("%s: texto acima do limite de leitura", e)
		}
		if _, ok := Clean(e, "SELECT '\xff' FROM t"); ok {
			t.Errorf("%s: UTF-8 inválido", e)
		}
		got, ok := Clean(e, "SELECT "+strings.Repeat("'segredo' AS coluna, ", 1000)+"x FROM t")
		if !ok || len(got) > MaxOutput || !strings.HasSuffix(got, Ellipsis) || strings.Contains(got, "segredo") {
			t.Errorf("%s: corte por tamanho: %v, %d bytes", e, ok, len(got))
		}
		if !Safe(e, got) {
			t.Errorf("%s: o texto cortado não passa na conferência", e)
		}
	}
	if _, ok := Clean("mysql", "SELECT 1"); ok {
		t.Error("banco desconhecido")
	}
}

// Um texto cortado em qualquer ponto nunca deixa passar parte de um valor.
func TestTruncatedInputNeverLeaks(t *testing.T) {
	const secret = "Zulmira"
	for _, e := range engines {
		raw := "SELECT a, '" + secret + "' FROM t WHERE nome = N'x''" + secret + "' AND b = '" + secret + "' -- " + secret + "\n AND c = 1"
		for i := range raw {
			if got, ok := Clean(e, raw[:i]); ok && strings.Contains(got, "Zul") {
				t.Fatalf("%s: corte em %d vazou: %q", e, i, got)
			}
		}
	}
}

// quoteAll devolve as formas corretas de escrever v como texto em cada banco.
func quoteAll(engine, v string) []string {
	plain := "'" + strings.ReplaceAll(v, "'", "''") + "'"
	switch engine {
	case SQLServer:
		return []string{plain, "N" + plain}
	case PostgreSQL:
		esc := strings.ReplaceAll(strings.ReplaceAll(v, `\`, `\\`), "'", `\'`)
		return []string{plain, "E'" + esc + "'", "$zz$" + v + "$zz$"}
	default:
		return []string{plain, "N" + plain, "q'~" + v + "~'", "nq'~" + v + "~'"}
	}
}

// check são as propriedades que valem para qualquer entrada.
func check(t *testing.T, engine, raw string) string {
	t.Helper()
	got, ok := Clean(engine, raw)
	if !ok {
		if got != "" {
			t.Fatalf("%s: retido, mas devolveu texto", engine)
		}
		return ""
	}
	if !Safe(engine, got) {
		t.Fatalf("%s: %q virou %q, que não passa na conferência", engine, raw, got)
	}
	if strings.ContainsAny(got, "'`\\;") || looseDigit.MatchString(got) {
		t.Fatalf("%s: %q virou %q, com cara de valor", engine, raw, got)
	}
	if !strings.HasSuffix(got, Ellipsis) {
		if again, ok := Clean(engine, got); !ok || again != got {
			t.Fatalf("%s: limpar de novo mudou %q para %q", engine, got, again)
		}
	}
	return got
}

// Algarismo que não faz parte de um nome nem de um parâmetro numerado.
var looseDigit = regexp.MustCompile(`(^|[^\p{L}0-9_$#@:])[0-9]`)

// Pedaços escolhidos para confundir o analisador, combinados ao acaso (semente fixa).
func TestRandomPieces(t *testing.T) {
	pieces := []string{"SELECT", "FROM", "t", "a", "IN", "(", ")", ",", ";", "'", "''", `"`, `\`, `\'`, "--", "/*", "*/", "\n", "\r",
		"$", "$$", "$tag$", "$1", "[", "]", "]]", "q'[", "]'", "q'!", "!'", "E'", "N'", "U&'", "X'", "0x1F", "1", "1e", ".5", "@p", ":b", ":1",
		"::", "?", "…", "é", "#", "`", "{", "}", "\u00a0", "\u2028", "AS", "UPDATE", "SET", "senha", "TRUE", "_", "x9"}
	r := rand.New(rand.NewPCG(25, 177))
	kept := 0
	for range 200_000 {
		e := engines[r.IntN(len(engines))]
		var b strings.Builder
		b.WriteString("SELECT ")
		for range 1 + r.IntN(12) {
			b.WriteString(pieces[r.IntN(len(pieces))])
			if r.IntN(2) == 0 {
				b.WriteByte(' ')
			}
		}
		if check(t, e, b.String()) != "" {
			kept++
		}
	}
	if kept < 1000 {
		t.Fatalf("só %d textos aceitos: o teste não exercita a limpeza", kept)
	}
}

// FuzzClean: o valor, escrito corretamente em cada banco, nunca aparece na saída.
func FuzzClean(f *testing.F) {
	for _, c := range load(f).Cases {
		f.Add(c.Raw, "x' OR 1=1 --")
	}
	f.Add("SELECT * FROM t WHERE a = ", "]'\"$$\\")
	f.Fuzz(func(t *testing.T, raw, value string) {
		const secret = "Zulmira"
		for _, e := range engines {
			check(t, e, raw)
			if strings.Contains(value, "~") || strings.Contains(value, "$") {
				continue // fecharia o próprio envelope de quoteAll
			}
			for _, q := range quoteAll(e, value+secret+value) {
				got := check(t, e, "SELECT a FROM t WHERE nome = "+q+" AND b = 1")
				if strings.Contains(got, secret) {
					t.Fatalf("%s: vazou o valor: %q", e, got)
				}
			}
		}
	})
}
