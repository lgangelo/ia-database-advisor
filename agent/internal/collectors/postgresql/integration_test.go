//go:build integration

package postgresql_test

// Teste de integração contra um PostgreSQL de verdade, rodado pelo passo "coletor PostgreSQL" do
// scripts/vm-test.sh — contra o PostgreSQL 17 da VM (compartilhado com outro app: só leitura,
// uma coleta de cada ciclo, nada de carga) e contra o contêiner oficial na versão mínima.
//
//	ADVISOR_PG_HOST, ADVISOR_PG_PORT, ADVISOR_PG_DATABASE   instância e banco da conexão
//	ADVISOR_PG_USER, ADVISOR_PG_PASSWORD   papel criado pelo script de GRANT
//	ADVISOR_PG_MAJOR          versão principal esperada (15, 17…)
//	ADVISOR_PG_ADMIN_PASSWORD só no contêiner: o "cliente" (postgres) gera carga entre as leituras
//	                          do pg_stat_statements; vazio = sem carga e sem exigir a média
//	ADVISOR_PG_EXPECT_PGSS    1 = o pg_stat_statements precisa estar instalado e coletando

import (
	"context"
	"log/slog"
	"os"
	"strconv"
	"testing"
	"time"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/payload"
)

func env(t *testing.T, k string) string {
	t.Helper()
	v := os.Getenv(k)
	if v == "" {
		t.Fatalf("variável %s não definida (rode pelo scripts/vm-test.sh)", k)
	}
	return v
}

func pgTarget(t *testing.T, user, password string) postgresql.Target {
	port, err := strconv.Atoi(env(t, "ADVISOR_PG_PORT"))
	if err != nil {
		t.Fatal(err)
	}
	return postgresql.Target{Host: env(t, "ADVISOR_PG_HOST"), Port: port, Database: env(t, "ADVISOR_PG_DATABASE"),
		User: user, Password: logging.NewSecret(password)}
}

func TestIntegrationRealCollection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	mon, err := postgresql.Open(pgTarget(t, env(t, "ADVISOR_PG_USER"), env(t, "ADVISOR_PG_PASSWORD")))
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	major, _ := strconv.Atoi(env(t, "ADVISOR_PG_MAJOR"))
	dbName := env(t, "ADVISOR_PG_DATABASE")

	scripts, err := postgresql.LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	caps, err := postgresql.Detect(ctx, mon, scripts)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("instância: %s (%s), login %s, pg_stat_statements %q, réplica %v",
		postgresql.MajorName(caps.Version.Major), caps.Version.Raw, caps.Login, caps.PgssSchema, caps.InRecovery)
	if caps.Version.Major != major {
		t.Fatalf("versão %d, esperada %d", caps.Version.Major, major)
	}
	if caps.Superuser {
		t.Fatal("o papel do script de GRANT não pode ser superusuário")
	}
	if m := caps.MissingPermissions(); len(m) != 0 {
		t.Fatalf("o script de GRANT deixou faltando: %v", postgresql.GrantStatements(caps.Login, m))
	}
	if p := caps.Check(); len(p) != 0 {
		t.Fatalf("instância recusada: %+v", p)
	}
	expectPgss := os.Getenv("ADVISOR_PG_EXPECT_PGSS") == "1"
	if expectPgss && caps.PgssSchema == "" {
		t.Fatal("pg_stat_statements não detectado")
	}

	// Somente leitura de verdade: nem a sessão nem o papel conseguem escrever.
	if _, err := mon.Query(ctx, "", "CREATE TABLE advisor_nao_pode (id int)"); err == nil {
		t.Fatal("o papel de monitoramento conseguiu criar tabela")
	} else {
		code, _ := postgresql.Classify(err)
		t.Logf("escrita recusada (SQLSTATE %s, código %s)", postgresql.SQLState(err), code)
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	c, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: mon, Log: log})
	if err != nil {
		t.Fatal(err)
	}
	fast := c.CollectFast(ctx)
	if v := find(t, fast, postgresql.CollectorInstance, "db_up", nil); v != 1 {
		t.Fatalf("db_up = %v", v)
	}
	for _, id := range postgresql.FastCollectors {
		if v := find(t, fast, id, "db_collector_up", nil); v != 1 {
			t.Errorf("%s falhou: %+v", id, c.Statuses())
		}
	}
	if v := find(t, fast, "postgresql.sessions", "db_connections_total", nil); v < 1 {
		t.Errorf("conexões: %v", v)
	}
	maxConn := find(t, fast, "postgresql.sessions", "db_connections_max", nil)
	if maxConn < 1 {
		t.Errorf("max_connections: %v", maxConn)
	}
	// Utilizável = max − superuser_reserved − reserved: com os padrões (3 e 0), max − 3.
	if v := find(t, fast, "postgresql.sessions", "db_connections_usable_max", nil); v < 1 || v > maxConn {
		t.Errorf("limite utilizável: %v (max_connections %v)", v, maxConn)
	}
	if v := find(t, fast, "postgresql.stat_database", "db_transactions_total", db(dbName)); v < 1 {
		t.Errorf("transações em %s: %v", dbName, v)
	}

	slow1 := c.CollectSlow(ctx)
	if v := find(t, slow1, "postgresql.database_size", "db_database_size_bytes", db(dbName)); v <= 0 {
		t.Errorf("tamanho do banco %s: %v", dbName, v)
	}
	all := append(fast, slow1...)

	if admin := os.Getenv("ADVISOR_PG_ADMIN_PASSWORD"); admin != "" {
		// Só no contêiner: carga do "cliente" entre as duas leituras (pg_stat_statements e cache).
		adm, err := postgresql.Open(pgTarget(t, "postgres", admin))
		if err != nil {
			t.Fatal(err)
		}
		defer adm.Close()
		for i := 0; i < 30; i++ {
			if _, err := adm.Query(ctx, "", "SELECT count(*) AS n FROM pg_class a CROSS JOIN pg_class b WHERE a.oid > "+strconv.Itoa(i)); err != nil {
				t.Fatal(err)
			}
		}
		fast2 := c.CollectFast(ctx)
		if v := find(t, fast2, "postgresql.stat_database", "db_cache_hit_ratio", nil); v <= 0 || v > 1 {
			t.Errorf("cache hit ratio: %v", v)
		}
		slow2 := c.CollectSlow(ctx)
		if expectPgss {
			avg := find(t, slow2, "postgresql.statements", "db_query_duration_ms", db(dbName))
			t.Logf("db_query_duration_ms{database=%s} = %.3f", dbName, avg)
			if avg <= 0 {
				t.Errorf("média do pg_stat_statements: %v", avg)
			}
		}
		all = append(append(all, fast2...), slow2...)
	}
	assertCatalog(t, all)
	if _, err := payload.NewTelemetryBatch(time.Now(), "0.0.0-vm", all); err != nil {
		t.Fatal(err)
	}
	for _, s := range c.Statuses() {
		t.Logf("%-26s %-8s %s", s.Collector, s.State, s.ErrorMessage)
		if s.State == postgresql.StateError {
			t.Errorf("%s com erro: %s [%s]", s.Collector, s.ErrorMessage, s.ErrorCode)
		}
	}
}
