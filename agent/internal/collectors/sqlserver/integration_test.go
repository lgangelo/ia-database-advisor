//go:build integration

// Como no binário do agente (cmd/advisor-agent/main.go): o contêiner 2017 usa o certificado
// autoassinado com número de série negativo.
//
//go:debug x509negativeserial=1

package sqlserver_test

// Teste de integração contra um SQL Server de verdade (contêiner oficial Developer), rodado pelo
// passo "sqlserver" do scripts/vm-test.sh:
//
//	ADVISOR_MSSQL_HOST, ADVISOR_MSSQL_PORT   instância
//	ADVISOR_MSSQL_USER, ADVISOR_MSSQL_PASSWORD   login criado pelo script de GRANT
//	ADVISOR_MSSQL_SA_PASSWORD   sa, só para gerar carga no banco de teste entre as coletas
//	ADVISOR_MSSQL_QS_DB         banco com Query Store ligado pelo "cliente" (o setup do teste)
//	ADVISOR_MSSQL_MAJOR         versão principal esperada (14, 17…)

import (
	"context"
	"log/slog"
	"os"
	"strconv"
	"testing"
	"time"

	"advisor/agent/internal/collectors/sqlserver"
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

func target(t *testing.T, user, pwVar string) sqlserver.Target {
	port, err := strconv.Atoi(env(t, "ADVISOR_MSSQL_PORT"))
	if err != nil {
		t.Fatal(err)
	}
	tg := sqlserver.Target{Host: env(t, "ADVISOR_MSSQL_HOST"), Port: port, User: user, Password: logging.NewSecret(env(t, pwVar))}
	tg.TrustServerCertificate = true // certificado autoassinado do contêiner
	return tg
}

func TestIntegrationRealCollection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	mon, err := sqlserver.Open(target(t, env(t, "ADVISOR_MSSQL_USER"), "ADVISOR_MSSQL_PASSWORD"))
	if err != nil {
		t.Fatal(err)
	}
	defer mon.Close()
	sa, err := sqlserver.Open(target(t, "sa", "ADVISOR_MSSQL_SA_PASSWORD"))
	if err != nil {
		t.Fatal(err)
	}
	defer sa.Close()
	qsDB := env(t, "ADVISOR_MSSQL_QS_DB")
	major, _ := strconv.Atoi(env(t, "ADVISOR_MSSQL_MAJOR"))

	scripts, err := sqlserver.LoadScripts()
	if err != nil {
		t.Fatal(err)
	}
	caps, err := sqlserver.Detect(ctx, mon, scripts)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("instância: %s %s, %s, login %s", sqlserver.ProductName(caps.Version.Major), caps.Version.Raw, caps.Edition, caps.Login)
	if caps.Version.Major != major {
		t.Fatalf("versão %d, esperada %d", caps.Version.Major, major)
	}
	if caps.Sysadmin {
		t.Fatal("o login do script de GRANT não pode ser sysadmin")
	}
	if m := caps.MissingPermissions(); len(m) != 0 {
		t.Fatalf("o script de GRANT deixou faltando: %v", sqlserver.GrantStatements(caps.Login, m))
	}
	if p := caps.Check(); len(p) != 0 {
		t.Fatalf("instância recusada: %+v", p)
	}
	qsOK := false
	for _, d := range caps.QueryStoreDatabases() {
		qsOK = qsOK || d.Name == qsDB
	}
	if !qsOK {
		t.Fatalf("Query Store do banco %s não detectado: %+v", qsDB, caps.Databases)
	}

	// Somente leitura de verdade: o login de monitoramento não consegue escrever.
	if _, err := mon.Query(ctx, qsDB, "CREATE TABLE dbo.advisor_nao_pode (id int)"); err == nil {
		t.Fatal("o login de monitoramento conseguiu criar tabela")
	} else if code, _ := sqlserver.Classify(err); code != sqlserver.CodePermissionDenied {
		t.Logf("escrita recusada com código %s: %v", code, err)
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	c, err := sqlserver.New(sqlserver.Options{InstanceRef: ref, Querier: mon, Log: log})
	if err != nil {
		t.Fatal(err)
	}
	fast := c.CollectFast(ctx)
	assertCatalog(t, fast)
	if v := find(t, fast, "sqlserver.instance", "db_up", nil); v != 1 {
		t.Fatalf("db_up = %v", v)
	}
	for _, id := range sqlserver.FastCollectors {
		if v := find(t, fast, id, "db_collector_up", nil); v != 1 {
			t.Errorf("%s falhou: %+v", id, c.Statuses())
		}
	}
	// O setup do teste deixa um banco em EMERGENCY, um em RESTORING e um OFFLINE.
	if v := find(t, fast, "sqlserver.instance", "db_database_state", db("advisor_emergencia")); v != 5 {
		t.Errorf("estado do banco em EMERGENCY: %v", v)
	}
	if v := find(t, fast, "sqlserver.instance", "db_database_state", db("advisor_restaurando")); v != 1 {
		t.Errorf("estado do banco em RESTORING: %v", v)
	}
	for _, d := range caps.Databases {
		if d.Name == "advisor_offline" {
			t.Logf("o login vê o banco OFFLINE: estado %s", d.StateName())
		}
	}
	if v := find(t, fast, "sqlserver.sessions", "db_connections_total", nil); v < 1 {
		t.Errorf("conexões: %v", v)
	}
	limit := find(t, fast, "sqlserver.sessions", "db_connections_max", nil)
	if limit < 1 {
		t.Errorf("limite de conexões: %v", limit)
	}
	// user connections = 0 (padrão dos contêineres) → utilizável 0 explícito; senão, igual ao limite.
	if v := find(t, fast, "sqlserver.sessions", "db_connections_usable_max", nil); v != 0 && v != limit {
		t.Errorf("limite utilizável: %v (limite %v)", v, limit)
	}

	// Contadores de desempenho, memória e log, com os nomes reais desta versão.
	if v := find(t, fast, "sqlserver.performance", "db_batch_requests_total", nil); v < 1 {
		t.Errorf("lotes de comandos: %v", v)
	}
	find(t, fast, "sqlserver.performance", "db_transactions_total", db(qsDB))
	if v := find(t, fast, "sqlserver.performance", "db_cache_hit_ratio", nil); v <= 0 || v > 1 {
		t.Errorf("acerto de cache: %v", v)
	}
	if v := find(t, fast, "sqlserver.performance", "db_page_life_expectancy_ms", nil); v <= 0 {
		t.Errorf("vida útil da página: %v ms", v)
	}
	memTotal := find(t, fast, "sqlserver.system", "db_server_memory_total_bytes", nil)
	if v := find(t, fast, "sqlserver.system", "db_server_memory_available_bytes", nil); v <= 0 || v > memTotal {
		t.Errorf("memória disponível: %v de %v", v, memTotal)
	}
	if v := find(t, fast, "sqlserver.transaction_log", "db_log_used_ratio", db(qsDB)); v <= 0 || v > 1 {
		t.Errorf("uso do log do banco %s: %v", qsDB, v)
	}
	find(t, fast, "sqlserver.transaction_log", "db_log_reuse_wait", db(qsDB))

	slow1 := c.CollectSlow(ctx)
	assertCatalog(t, slow1)
	if v := find(t, slow1, "sqlserver.database_size", "db_database_size_bytes", db(qsDB)); v <= 0 {
		t.Errorf("tamanho do banco %s: %v", qsDB, v)
	}
	if v := find(t, slow1, "sqlserver.database_size", "db_io_reads_total", db(qsDB)); v < 1 {
		t.Errorf("leituras do banco %s: %v", qsDB, v)
	}
	find(t, slow1, "sqlserver.database_size", "db_io_read_stall_ms_total", db(qsDB))
	volumes := 0
	for _, it := range slow1 {
		for _, m := range it.Metrics {
			if m.Name == "db_volume_available_bytes" {
				volumes++
				t.Logf("volume %q: %.0f bytes livres", m.Labels["mount"], m.Value)
			}
		}
	}
	if volumes == 0 {
		t.Errorf("nenhum volume: %+v", c.Statuses())
	}
	// O setup do teste faz backup do banco do Query Store e cria advisor_sembackup sem nenhum.
	if v := find(t, slow1, sqlserver.CollectorBackups, "db_backup_recorded", db(qsDB)); v != 1 {
		rows, err := sa.Query(ctx, "master", "SELECT d.name, CONVERT(varchar(30), d.create_date, 121) AS criado, "+
			"CONVERT(varchar(30), b.backup_finish_date, 121) AS copia, b.type, b.server_name, @@SERVERNAME AS servidor "+
			"FROM sys.databases AS d LEFT JOIN msdb.dbo.backupset AS b ON b.database_name = d.name WHERE d.database_id > 4")
		t.Errorf("backup do banco %s não encontrado (%v): %+v; msdb: %+v (%v)", qsDB, v, c.Statuses(), rows, err)
	}
	if v := find(t, slow1, sqlserver.CollectorBackups, "db_backup_age_ms", db(qsDB)); v > 3_600_000 {
		t.Errorf("idade do backup recém-feito: %v ms", v)
	}
	if v := find(t, slow1, sqlserver.CollectorBackups, "db_backup_recorded", db("advisor_sembackup")); v != 0 {
		t.Errorf("banco sem backup: %v", v)
	}
	find(t, slow1, sqlserver.CollectorBackups, "db_backup_log_age_ms", db("advisor_sembackup")) // modelo FULL
	// A permissão no msdb é só a da tabela de histórico.
	if _, err := mon.Query(ctx, "msdb", "SELECT TOP 1 name FROM dbo.sysjobs"); err == nil {
		t.Error("o login de monitoramento leu outra tabela do msdb")
	}
	// Carga entre as duas leituras do Query Store (como sa, simulando a aplicação do cliente).
	for i := 0; i < 30; i++ {
		if _, err := sa.Query(ctx, qsDB, "SELECT COUNT(*) AS n FROM sys.objects AS a CROSS JOIN sys.objects AS b WHERE a.object_id > "+strconv.Itoa(i)); err != nil {
			t.Fatal(err)
		}
	}
	// O uso de CPU precisa de duas coletas; a carga acima garante processador usado.
	fast2 := c.CollectFast(ctx)
	assertCatalog(t, fast2)
	if v := find(t, fast2, "sqlserver.system", "db_cpu_usage_ratio", nil); v <= 0 || v > 1 {
		t.Errorf("uso de CPU: %v", v)
	}
	slow2 := c.CollectSlow(ctx)
	assertCatalog(t, slow2)
	if v := find(t, slow2, "sqlserver.query_store", "db_collector_up", nil); v != 1 {
		t.Fatalf("query_store falhou: %+v", c.Statuses())
	}
	avg := find(t, slow2, "sqlserver.query_store", "db_query_duration_ms", db(qsDB))
	t.Logf("db_query_duration_ms{database=%s} = %.3f", qsDB, avg)
	if avg <= 0 {
		t.Errorf("média do Query Store: %v", avg)
	}

	// O lote completo passa pelo formato do contrato.
	all := append(append(fast, slow1...), slow2...)
	if _, err := payload.NewTelemetryBatch(time.Now(), "0.0.0-vm", all); err != nil {
		t.Fatal(err)
	}
	for _, s := range c.Statuses() {
		t.Logf("%-26s %-8s %s", s.Collector, s.State, s.ErrorMessage)
	}
}
