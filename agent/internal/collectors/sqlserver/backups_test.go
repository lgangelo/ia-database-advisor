package sqlserver_test

import (
	"context"
	"os"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/sqlserver"
)

func TestBackupsPerDatabase(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2019_ok.json", nil)
	items := c.CollectSlow(context.Background())
	assertCatalog(t, items)
	const id = sqlserver.CollectorBackups
	for _, k := range []struct {
		metric, db string
		want       float64
	}{
		{"db_backup_recorded", "app", 1},
		{"db_backup_age_ms", "app", 7_200_000},
		{"db_backup_log_age_ms", "app", 900_000},
		{"db_backup_recorded", "legado", 0},
		{"db_backup_age_ms", "legado", 3_024_000_000},
		{"db_backup_age_ms", "relogio", 0},
	} {
		if got := find(t, items, id, k.metric, db(k.db)); got != k.want {
			t.Errorf("%s{%s} = %v, esperado %v", k.metric, k.db, got, k.want)
		}
	}
	// Modelo SIMPLE não tem backup de log: nenhuma amostra, em vez de um valor inventado.
	for _, it := range items {
		for _, m := range it.Metrics {
			if m.Name == "db_backup_log_age_ms" && m.Labels["database"] != "app" {
				t.Errorf("log de banco SIMPLE enviado: %+v", m)
			}
		}
	}
}

// Quem instalou antes do coletor não tem a permissão no msdb: cobertura parcial com o que fazer,
// sem item (db_collector_up = 0 abriria a DB-010) e sem afetar os outros coletores.
func TestBackupsWithoutPermissionIsPartialCoverage(t *testing.T) {
	c, _ := newCollector(t, "sqlserver2025_missing_permissions.json", nil)
	if items := c.CollectSlow(context.Background()); has(items, sqlserver.CollectorBackups, "db_collector_up") {
		t.Error("sem permissão no msdb não deveria gerar item")
	}
	for _, s := range c.HeartbeatStatuses() {
		if s.ID != sqlserver.CollectorBackups {
			continue
		}
		if s.State != sqlserver.StateDisabled || s.LastError == nil || s.LastError.Code != sqlserver.CodeBackupHistoryDenied {
			t.Fatalf("estado: %+v", s)
		}
		if !strings.Contains(s.LastError.Message, "db grants") || len(s.LastError.Message) > 500 {
			t.Errorf("mensagem: %q", s.LastError.Message)
		}
		return
	}
	t.Fatal("coletor de backup fora do heartbeat")
}

func TestBackupsScriptReadsOnlyDates(t *testing.T) {
	b, err := os.ReadFile("../../../scripts/sqlserver/backups.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, col := range []string{"user_name", "machine_name", "physical_device_name", "backupmediafamily", "description"} {
		if strings.Contains(string(b), col) {
			t.Errorf("backups.sql não deve ler %s", col)
		}
	}
}
