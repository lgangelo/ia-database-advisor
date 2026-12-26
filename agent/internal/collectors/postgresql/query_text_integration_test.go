//go:build integration

package postgresql_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/payload"
)

// Num banco de verdade, com o usuário do script de GRANT: o comando chega ao buffer sem o valor
// conhecido, que está no texto que o banco devolve (D-25). Desligado, nada é lido.
func TestIntegrationQueryTexts(t *testing.T) {
	admin := os.Getenv("ADVISOR_PG_ADMIN_PASSWORD")
	if admin == "" || os.Getenv("ADVISOR_PG_EXPECT_PGSS") != "1" {
		t.Skip("só no contêiner: aqui o teste gera carga")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	mon, err := postgresql.Open(pgTarget(t, env(t, "ADVISOR_PG_USER"), env(t, "ADVISOR_PG_PASSWORD")))
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	client, err := postgresql.Open(pgTarget(t, "postgres", admin))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	const secret, number = "ValorSecretoDaVM", "4815162"
	const load = "SELECT count(*) AS n /* " + secret + " */ FROM pg_attribute AS advisor_sentinela CROSS JOIN pg_namespace AS b WHERE advisor_sentinela.attname <> '" + secret + "' AND b.oid <> 4815162"
	var logs bytes.Buffer
	allowed := ""
	c, err := postgresql.New(postgresql.Options{
		InstanceRef: "0193f6a0-1111-7222-8333-444455556666",
		Querier:     mon,
		Log:         slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		QueryTexts:  func() string { return allowed },
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &sink{}
	c.CollectFast(ctx)
	slow := c.Tasks(s, "0.0.0-vm", time.Minute, nil)[1]
	cycle := func() {
		t.Helper()
		for range 10 {
			if _, err := client.Query(ctx, "", load); err != nil {
				t.Fatal(err)
			}
		}
		if err := slow.Run(ctx); err != nil {
			t.Fatal(err)
		}
	}
	// texts confere tudo o que iria para a plataforma e devolve os textos.
	texts := func() (clean []string, withheld int) {
		t.Helper()
		for _, it := range s.items {
			body := it.Body
			if it.ContentEncoding == "gzip" {
				zr, err := gzip.NewReader(bytes.NewReader(it.Body))
				if err != nil {
					t.Fatal(err)
				}
				if body, err = io.ReadAll(zr); err != nil {
					t.Fatal(err)
				}
			}
			if strings.Contains(string(body), secret) || strings.Contains(string(body), number) {
				t.Fatal("o valor conhecido saiu num lote")
			}
			sets, err := payload.QueryTextSets(it)
			if err != nil {
				t.Fatal(err)
			}
			for _, set := range sets {
				for _, q := range set.Texts {
					if q.Text == nil {
						withheld++
					} else {
						clean = append(clean, *q.Text)
					}
				}
			}
		}
		return clean, withheld
	}

	cycle()
	cycle()
	if clean, withheld := texts(); len(clean)+withheld != 0 {
		t.Fatalf("desligado, mas saíram %d textos", len(clean)+withheld)
	}
	allowed = "0193f6c2-7a1b-7c3d-8e4f-0000000000c1"
	cycle()
	clean, withheld := texts()
	t.Logf("%d textos sem valores, %d retidos", len(clean), withheld)
	found := false
	for _, text := range clean {
		// O PostgreSQL troca as constantes por $1; nos outros, quem troca é o agente.
		if strings.Contains(strings.ToLower(text), "advisor_sentinela") && strings.ContainsAny(text, "?$") {
			found = true
			t.Logf("comando da carga: %s", text)
		}
	}
	if !found {
		t.Errorf("o comando da carga não chegou: %q\n%s", clean, logs.String())
	}
	if strings.Contains(logs.String(), secret) || strings.Contains(logs.String(), "advisor_sentinela") {
		t.Error("texto de consulta no log do agente")
	}
}
