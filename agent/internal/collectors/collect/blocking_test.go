package collect

import (
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/payload"
)

// O mesmo padrão do contrato (clientTextSchema).
var contractText = regexp.MustCompile("^[^\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Zl}\\p{Zp}]{1,128}$")

func TestClientText(t *testing.T) {
	for in, want := range map[string]string{
		"psql":                     "psql",
		"  Relatório \t\n mensal ": "Relatório mensal",
		"app\u202Egpj.exe":         "app gpj.exe",
		"a\x00b\x1b[31m":           "a b [31m",
		"a\u200bb\u2028c\ue000d":   "a b c d",
		"inv\xffalido":             "inv alido",
		"日本 😀":                     "日本 😀",
		"<b>x</b>":                 "<b>x</b>",
		strings.Repeat("é", 300):   strings.Repeat("é", 128),
	} {
		got := ClientText(in)
		if got == nil || *got != want {
			t.Errorf("%q: %v, esperado %q", in, got, want)
			continue
		}
		if !contractText.MatchString(*got) {
			t.Errorf("%q: o contrato recusaria %q", in, *got)
		}
	}
	for _, in := range []string{"", " ", "\x00\u202e"} {
		if got := ClientText(in); got != nil {
			t.Errorf("%q: %q, esperado nil", in, *got)
		}
	}
}

func TestRootBlockers(t *testing.T) {
	cases := map[string]struct {
		edges []BlockEdge
		want  map[int64]int
	}{
		"um segura quatro":             {[]BlockEdge{{2, 1}, {3, 1}, {4, 1}, {5, 1}}, map[int64]int{1: 4}},
		"cadeia conta os indiretos":    {[]BlockEdge{{2, 1}, {3, 2}, {4, 3}}, map[int64]int{1: 3}},
		"fila: repetido conta uma vez": {[]BlockEdge{{2, 1}, {3, 1}, {3, 2}, {3, 1}}, map[int64]int{1: 2}},
		"duas origens":                 {[]BlockEdge{{3, 1}, {3, 2}}, map[int64]int{1: 1, 2: 1}},
		"órfã (-2)":                    {[]BlockEdge{{7, -2}}, map[int64]int{-2: 1}},
		"impasse não tem origem":       {[]BlockEdge{{1, 2}, {2, 1}}, map[int64]int{}},
		"ciclo abaixo da origem":       {[]BlockEdge{{2, 1}, {2, 3}, {3, 2}}, map[int64]int{1: 2}},
		"a própria sessão":             {[]BlockEdge{{1, 1}}, map[int64]int{}},
	}
	for name, c := range cases {
		if got := RootBlockers(c.edges); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, esperado %v", name, got, c.want)
		}
	}
}

func TestNewBlockingSnapshot(t *testing.T) {
	at := time.Date(2026, 12, 25, 17, 40, 0, 123456789, time.FixedZone("BRT", -3*3600))
	if NewBlockingSnapshot("x", at, []payload.BlockingSession{{BlockedCount: 0}}) != nil {
		t.Error("sem sessão segurando: nil")
	}
	var in []payload.BlockingSession
	for i := 1; i <= 15; i++ {
		in = append(in, payload.BlockingSession{BlockedCount: i})
	}
	in[0].BlockedCount = 5_000_000
	s := NewBlockingSnapshot("x", at, in)
	if len(s.Sessions) != payload.MaxBlockingSessions || s.Sessions[0].BlockedCount != 1_000_000 || s.Sessions[1].BlockedCount != 15 {
		t.Errorf("ordem e limite: %+v", s.Sessions)
	}
	if got := s.CollectedAt.Format(time.RFC3339Nano); got != "2026-12-25T20:40:00.123Z" {
		t.Errorf("horário: %s", got)
	}
}

func TestOpenMsAndOptFlag(t *testing.T) {
	if OpenMs(nil) != nil || OptFlag(nil) != nil {
		t.Error("nulo continua nulo")
	}
	if v := OpenMs(int64(-5)); v == nil || *v != 0 {
		t.Error("relógio para trás vira 0")
	}
	if v := OptFlag(true); v == nil || !*v {
		t.Error("true")
	}
}
