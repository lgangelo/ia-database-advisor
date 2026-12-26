package oracle_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/oracle/oracletest"
	"advisor/agent/internal/payload"
)

type sink struct{ items []buffer.Item }

func (s *sink) Enqueue(_ context.Context, it buffer.Item) (int, error) {
	s.items = append(s.items, it)
	return 0, nil
}

// Do ciclo lento ao lote: desligado, o script nem roda; ligado, sai um lote à parte, sem o valor, e
// uma vez só (D-25, T-178).
func TestQueryTexts(t *testing.T) {
	const consent = "0193f6c2-7a1b-7c3d-8e4f-0000000000c1"
	for _, allowed := range []string{"", consent} {
		r, err := oracletest.Load(filepath.Join("testdata", "oracle26ai_cdb_ok.json"))
		if err != nil {
			t.Fatal(err)
		}
		c, err := oracle.New(oracle.Options{
			InstanceRef: "0193f6a0-1111-7222-8333-444455556666",
			Querier:     r,
			Log:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			QueryTexts:  func() string { return allowed },
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, s := context.Background(), &sink{}
		c.CollectFast(ctx)
		slow := c.Tasks(s, "0.5.0", time.Minute, nil)[1]
		for range 3 { // a 1ª leitura não tem intervalo; da 3ª em diante não há texto novo
			if err := slow.Run(ctx); err != nil {
				t.Fatal(err)
			}
		}
		var sets []payload.QueryTextSet
		for _, it := range s.items {
			got, err := payload.QueryTextSets(it)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) > 0 && it.Kind != string(payload.KindQueryText) {
				t.Errorf("texto num lote do tipo %s", it.Kind)
			}
			sets = append(sets, got...)
		}
		if allowed == "" {
			if len(sets) != 0 || r.Calls(oracle.CollectorQueryText) != 0 {
				t.Errorf("desligado: %d lotes, %d leituras", len(sets), r.Calls(oracle.CollectorQueryText))
			}
			continue
		}
		if len(sets) != 1 || len(sets[0].Texts) != 1 || sets[0].ConsentID != consent || r.Calls(oracle.CollectorQueryText) != 1 {
			t.Fatalf("esperado um texto, uma vez: %+v, %d leituras", sets, r.Calls(oracle.CollectorQueryText))
		}
		got := sets[0].Texts[0]
		if b, _ := json.Marshal(sets); strings.Contains(string(b), "Zulmira") {
			t.Fatalf("o valor saiu no lote: %s", b)
		}
		if got.Text == nil || *got.Text != "SELECT nome FROM clientes WHERE nome = ? AND id = :1" || [2]string{got.Database, got.QueryID} != [2]string{"FREEPDB1", "7h35uxf5uhmm1"} {
			t.Errorf("texto: %+v", got)
		}
	}
}
