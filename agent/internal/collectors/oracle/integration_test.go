//go:build integration

package oracle_test

// Teste de integração contra um Oracle de verdade, rodado pelo passo "coletor Oracle" do
// scripts/vm-test.sh, contra o contêiner container-registry.oracle.com/database/free (26ai, CDB
// com a PDB FREEPDB1; T-104). O usuário de monitoramento é criado pelo script de GRANT da versão.
//
//	ADVISOR_ORA_HOST, ADVISOR_ORA_PORT, ADVISOR_ORA_SERVICE   instância e service name (CDB$ROOT)
//	ADVISOR_ORA_USER, ADVISOR_ORA_PASSWORD   usuário comum criado pelo script de GRANT
//	ADVISOR_ORA_MAJOR        versão principal esperada (19, 21, 23 para a 26ai)
//	ADVISOR_ORA_PDB          uma PDB que precisa aparecer no rótulo database (ex.: FREEPDB1)

import (
	"context"
	"log/slog"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/collectors/oracle"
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

func TestIntegrationRealCollection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	port, err := strconv.Atoi(env(t, "ADVISOR_ORA_PORT"))
	if err != nil {
		t.Fatal(err)
	}
	mon, err := oracle.Open(oracle.Target{Host: env(t, "ADVISOR_ORA_HOST"), Port: port, Service: env(t, "ADVISOR_ORA_SERVICE"),
		User: env(t, "ADVISOR_ORA_USER"), Password: logging.NewSecret(env(t, "ADVISOR_ORA_PASSWORD"))})
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	major, _ := strconv.Atoi(env(t, "ADVISOR_ORA_MAJOR"))
	pdb := env(t, "ADVISOR_ORA_PDB")

	scripts, err := oracle.LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	caps, err := oracle.Detect(ctx, mon, scripts)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("instância: %s (%s), edição %s, CDB %v, contêiner %s, login %s, contêineres %v",
		oracle.ReleaseName(caps.Version), caps.Version.Raw, caps.Edition, caps.CDB, caps.ConName, caps.Login, caps.Databases)
	if caps.Version.Major != major {
		t.Fatalf("versão %d, esperada %d", caps.Version.Major, major)
	}
	if caps.DBARole || caps.AnyDictionary || caps.CatalogRole {
		t.Fatal("o usuário do script de GRANT não pode ter DBA, SELECT ANY DICTIONARY nem SELECT_CATALOG_ROLE")
	}
	if m := caps.MissingPermissions(); len(m) != 0 {
		t.Fatalf("o script de GRANT deixou faltando: %v", oracle.GrantStatements(caps.Login, m, caps.CDB))
	}
	if p := caps.Check(); len(p) != 0 {
		t.Fatalf("instância recusada: %+v", p)
	}
	if !slices.Contains(caps.Databases, pdb) || slices.Contains(caps.Databases, "PDB$SEED") {
		t.Fatalf("contêineres coletados: %v (esperada %s, sem a PDB$SEED)", caps.Databases, pdb)
	}

	// Somente leitura de verdade: o usuário não cria tabela nem lê o texto das consultas por outro caminho.
	if _, err := mon.Query(ctx, "CREATE TABLE advisor_nao_pode (id NUMBER)"); err == nil {
		t.Fatal("o usuário de monitoramento conseguiu criar tabela")
	} else {
		code, _ := oracle.Classify(err)
		t.Logf("escrita recusada (ORA-%05d, código %s)", oracle.OraCode(err), code)
	}
	if _, err := mon.Query(ctx, "SELECT COUNT(*) AS n FROM dba_users"); err == nil {
		t.Fatal("o usuário de monitoramento lê DBA_USERS: privilégio além do script de GRANT")
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	c, err := oracle.New(oracle.Options{InstanceRef: ref, Querier: mon, Log: log})
	if err != nil {
		t.Fatal(err)
	}
	fast := c.CollectFast(ctx)
	if v := find(t, fast, oracle.CollectorInstance, "db_up", nil); v != 1 {
		t.Fatalf("db_up = %v", v)
	}
	for _, id := range oracle.FastCollectors {
		if v := find(t, fast, id, "db_collector_up", nil); v != 1 {
			t.Errorf("%s falhou: %+v", id, c.Statuses())
		}
	}
	// Conexões são da instância inteira (catálogo: sem rótulo); por contêiner vão as sessões ativas.
	if v := find(t, fast, "oracle.sessions", "db_connections_total", nil); v < 1 {
		t.Errorf("conexões na instância: %v", v)
	}
	if v := find(t, fast, "oracle.sessions", "db_connections_max", nil); v < 10 {
		t.Errorf("parâmetro sessions: %v", v)
	}
	slow := c.CollectSlow(ctx)
	for _, name := range []string{caps.ConName, pdb} {
		if v := find(t, slow, "oracle.database_size", "db_database_size_bytes", db(name)); v <= 0 {
			t.Errorf("tamanho de %s: %v", name, v)
		}
	}
	if v := find(t, slow, "oracle.tablespaces", "db_tablespace_used_bytes", map[string]string{"database": pdb, "tablespace": "SYSTEM", "contents": "permanent"}); v <= 0 {
		t.Errorf("tablespace SYSTEM de %s: %v", pdb, v)
	}
	for _, it := range slow {
		for _, m := range it.Metrics {
			if tb := m.Labels["tablespace"]; tb == "TEMP" || strings.HasPrefix(tb, "UNDO") {
				t.Errorf("tablespace %s não é PERMANENT e não devia ser enviada", tb)
			}
		}
	}
	// Backup do RMAN e rotinas criados pelo vm-test.sh (oracle_continuity).
	for _, kind := range []string{"full", "incremental", "log"} {
		if v := find(t, slow, oracle.CollectorRMAN, "db_backup_kind_age_ms", kindOf(caps.DBName, kind)); v > 3600e3 {
			t.Errorf("backup %s de há %v ms", kind, v)
		}
	}
	for metric, want := range map[string]float64{"db_backup_recorded": 1, "db_backup_last_run_ok": 1, "db_backup_failures": 0} {
		if v := find(t, slow, oracle.CollectorRMAN, metric, db(caps.DBName)); v != want {
			t.Errorf("%s = %v, esperado %v", metric, v, want)
		}
	}
	if v := find(t, slow, oracle.CollectorStandby, "db_standby_count", nil); v != 0 {
		t.Errorf("standby: %v", v)
	}
	for name, want := range map[string]float64{"ADVISOR_CERTA": 1, "ADVISOR_FALHA": 0} {
		if v := find(t, slow, oracle.CollectorRoutines, "db_routine_last_run_ok", routine(pdb, name)); v != want {
			t.Errorf("%s: última execução %v, esperado %v", name, v, want)
		}
	}
	if v := find(t, slow, oracle.CollectorRoutines, "db_routine_failures", routine(pdb, "ADVISOR_FALHA")); v < 1 {
		t.Errorf("falhas em 24 h: %v", v)
	}
	if v := find(t, slow, oracle.CollectorRoutines, "db_routine_state", routine(pdb, "ADVISOR_PARADA")); v != 0 {
		t.Errorf("rotina desativada: %v", v)
	}
	dbmsJob := false // o DBMS_JOB aparece como rotina do Scheduler
	for _, it := range slow {
		for _, m := range it.Metrics {
			dbmsJob = dbmsJob || strings.HasPrefix(m.Labels["routine"], "DBMS_JOB$_")
		}
	}
	if !dbmsJob {
		t.Error("a rotina do DBMS_JOB não veio em CDB_SCHEDULER_JOBS")
	}
	// Sem espera fixa: a coleta lenta entre as duas rápidas já move os contadores (leituras lógicas).
	fast2 := c.CollectFast(ctx)
	if v := find(t, fast2, "oracle.sysstat", "db_cache_hit_ratio", nil); v <= 0 || v > 1 {
		t.Errorf("cache hit ratio: %v", v)
	}
	slow2 := c.CollectSlow(ctx)
	all := append(append(append(fast, slow...), fast2...), slow2...)
	assertCatalog(t, all)
	if _, err := payload.NewTelemetryBatch(time.Now(), "0.0.0-vm", all); err != nil {
		t.Fatal(err)
	}
	for _, s := range c.Statuses() {
		t.Logf("%-22s %-8s %s", s.Collector, s.State, s.ErrorMessage)
		if s.State == oracle.StateError {
			t.Errorf("%s com erro: %s [%s]", s.Collector, s.ErrorMessage, s.ErrorCode)
		}
	}
}
