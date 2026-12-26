package querytext

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/sqltext"
)

type sink struct {
	items []buffer.Item
	err   error
}

func (s *sink) Enqueue(_ context.Context, it buffer.Item) (int, error) {
	if s.err != nil {
		return 0, s.err
	}
	s.items = append(s.items, it)
	return 0, nil
}

func (s *sink) texts(t *testing.T) (out []payload.QueryText) {
	t.Helper()
	for _, it := range s.items {
		sets, err := payload.QueryTextSets(it)
		if err != nil {
			t.Fatal(err)
		}
		for _, set := range sets {
			out = append(out, set.Texts...)
		}
	}
	return out
}

// shown imita o item de query_stats com estas consultas.
func shown(ids ...string) []payload.TelemetryItem {
	it := payload.TelemetryItem{Collector: "postgresql.query_stats"}
	for _, id := range ids {
		it.Metrics = append(it.Metrics, payload.TelemetrySample{
			Name: "db_statement_executions", Labels: map[string]string{"database": "app", "query_id": id},
		})
	}
	return []payload.TelemetryItem{it}
}

type fixture struct {
	s       *Sender
	consent string
	now     time.Time
	texts   map[string]string
	err     error
	asked   []string
	logs    bytes.Buffer
}

func newFixture() *fixture {
	f := &fixture{consent: "c1", now: time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC), texts: map[string]string{}}
	f.s = &Sender{
		Engine:  sqltext.PostgreSQL,
		Ref:     "banco",
		Allowed: func() string { return f.consent },
		Read: func(_ context.Context, ids string) ([]Raw, error) {
			f.asked = append(f.asked, ids)
			var out []Raw
			for _, id := range strings.Split(ids, ",") {
				if text, ok := f.texts[id]; ok {
					out = append(out, Raw{Database: "app", ID: id, Text: text})
				}
			}
			return out, f.err
		},
		Code: func(error) string { return "QUERY_FAILED" },
		Log:  slog.New(slog.NewTextHandler(&f.logs, nil)),
		Now:  func() time.Time { return f.now },
	}
	return f
}

var ctx = context.Background()

func TestOffReadsNothing(t *testing.T) {
	f, s := newFixture(), &sink{}
	f.consent = ""
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	var nilSender *Sender
	nilSender.Send(ctx, s, "0.5.0", shown("1"))
	if len(f.asked) != 0 || len(s.items) != 0 {
		t.Fatalf("desligado: leu %v, gravou %d", f.asked, len(s.items))
	}
}

func TestOnceUntilConsentChanges(t *testing.T) {
	f, s := newFixture(), &sink{}
	f.texts["1"], f.texts["2"] = "SELECT 'Zulmira'", "SELECT 'Zul" // a segunda não dá para limpar
	for range 3 {
		f.s.Send(ctx, s, "0.5.0", shown("1", "2"))
	}
	got := s.texts(t)
	if len(f.asked) != 1 || len(got) != 2 || got[0].Text == nil || *got[0].Text != "SELECT ?" || got[1].Text != nil {
		t.Fatalf("uma vez cada, retido só com o id: %v %+v", f.asked, got)
	}
	f.consent = "c2"
	f.s.Send(ctx, s, "0.5.0", shown("1", "2"))
	if len(s.texts(t)) != 4 {
		t.Error("autorização nova recomeça")
	}
	f.now = f.now.Add(forgetAfter + time.Hour)
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	if len(s.texts(t)) != 5 {
		t.Error("consulta esquecida pelo prazo volta a ser enviada")
	}
}

func TestFailuresRetryAndNeverLogText(t *testing.T) {
	f, s := newFixture(), &sink{err: errors.New("disco cheio")}
	f.texts["1"] = "SELECT 'Zulmira'"
	f.err = errors.New("erro perto de 'Zulmira'")
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	f.err = nil
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	s.err = nil
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	if len(s.texts(t)) != 1 || len(f.asked) != 3 {
		t.Errorf("deveria tentar de novo: %d textos, %d leituras", len(s.texts(t)), len(f.asked))
	}
	if strings.Contains(f.logs.String(), "Zulmira") || !strings.Contains(f.logs.String(), "QUERY_FAILED") {
		t.Errorf("log: %s", f.logs.String())
	}
}

func TestTurnedOffWhileReading(t *testing.T) {
	f, s := newFixture(), &sink{}
	f.texts["1"] = "SELECT 1"
	read := f.s.Read
	f.s.Read = func(c context.Context, ids string) ([]Raw, error) {
		f.consent = ""
		return read(c, ids)
	}
	f.s.Send(ctx, s, "0.5.0", shown("1"))
	if len(s.items) != 0 {
		t.Error("desligado durante a leitura não pode gravar")
	}
}

func TestIdentifiersAreChecked(t *testing.T) {
	f, s := newFixture(), &sink{}
	f.s.Send(ctx, s, "0.5.0", shown("1}'); DROP TABLE t; --", "0x1F", "", "(sem nome)", "-42"))
	if len(f.asked) != 1 || f.asked[0] != "-42" {
		t.Errorf("identificadores no script: %q", f.asked)
	}
}

func TestLimitAndMissingTexts(t *testing.T) {
	f, s := newFixture(), &sink{}
	var ids []string
	for i := range payload.MaxQueryTexts * 2 {
		ids = append(ids, fmt.Sprint(i))
		if i >= payload.MaxQueryTexts {
			f.texts[fmt.Sprint(i)] = "SELECT 1"
		}
	}
	f.s.Send(ctx, s, "0.5.0", shown(ids...))
	f.s.Send(ctx, s, "0.5.0", shown(ids...))
	if got := len(s.texts(t)); got != payload.MaxQueryTexts {
		t.Errorf("texto que sumiu do cache não pode segurar os outros: %d", got)
	}
	for range 3 * maxTries {
		f.s.Send(ctx, s, "0.5.0", shown(ids...))
	}
	if n := len(f.asked); n != maxTries+1 {
		t.Errorf("deveria desistir depois de %d tentativas; leu %d vezes", maxTries, n)
	}
}
