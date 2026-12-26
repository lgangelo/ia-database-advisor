package oracle_test

import (
	"context"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/payload"
)

func kindOf(database, kind string) map[string]string {
	return map[string]string{"database": database, "kind": kind}
}
func routine(database, name string) map[string]string {
	return map[string]string{"database": database, "routine": name}
}

func collectAll(t *testing.T, fixture string) (*oracle.Collector, []payload.TelemetryItem) {
	t.Helper()
	c, _ := newCollector(t, fixture, nil)
	ctx := context.Background()
	items := append(c.CollectFast(ctx), c.CollectSlow(ctx)...)
	assertCatalog(t, items)
	return c, items
}

func TestContinuityOnPrimary(t *testing.T) {
	_, items := collectAll(t, "oracle26ai_cdb_ok.json")
	for _, x := range []struct {
		collector, metric string
		labels            map[string]string
		want              float64
	}{
		{oracle.CollectorRMAN, "db_backup_recorded", db("FREE"), 1},
		{oracle.CollectorRMAN, "db_backup_age_ms", db("FREE"), 7200e3},
		{oracle.CollectorRMAN, "db_backup_log_age_ms", db("FREE"), 1200e3},
		{oracle.CollectorRMAN, "db_backup_interval_ms", db("FREE"), 86400e3},
		{oracle.CollectorRMAN, "db_backup_last_run_ok", db("FREE"), 1},
		{oracle.CollectorRMAN, "db_backup_failures", db("FREE"), 1},
		{oracle.CollectorRMAN, "db_backup_kind_age_ms", kindOf("FREE", "full"), 180000e3},
		{oracle.CollectorRMAN, "db_backup_kind_duration_ms", kindOf("FREE", "full"), 5400e3},
		{oracle.CollectorRMAN, "db_backup_kind_interval_ms", kindOf("FREE", "log"), 3600e3},
		{oracle.CollectorStandby, "db_standby_count", nil, 1},
		{oracle.CollectorStandby, "db_standby_lag_ms", map[string]string{"standby": "FREE_DR"}, 900e3},
		{oracle.CollectorStandby, "db_standby_sync_age_ms", map[string]string{"standby": "FREE_DR"}, 600e3},
		{oracle.CollectorStandby, "db_standby_interval_ms", map[string]string{"standby": "FREE_DR"}, 1800e3},
		{oracle.CollectorStandby, "db_standby_destination_ok", map[string]string{"standby": "FREE_DR"}, 1},
		{oracle.CollectorRoutines, "db_routine_count", db("FREEPDB1"), 3},
		{oracle.CollectorRoutines, "db_routine_count", db("CDB$ROOT"), 0},
		{oracle.CollectorRoutines, "db_routine_last_run_ok", routine("FREEPDB1", "CARGA_NOTURNA"), 0},
		{oracle.CollectorRoutines, "db_routine_delay_ms", routine("FREEPDB1", "CARGA_NOTURNA"), 1800e3},
		{oracle.CollectorRoutines, "db_routine_failures", routine("FREEPDB1", "CARGA_NOTURNA"), 2},
		{oracle.CollectorRoutines, "db_routine_next_run_ms", routine("FREEPDB1", "CARGA_NOTURNA (2)"), 240e3},
		{oracle.CollectorRoutines, "db_routine_state", routine("FREEPDB1", "DBMS_JOB$_21"), 0},
	} {
		if got := find(t, items, x.collector, x.metric, x.labels); got != x.want {
			t.Errorf("%s %v = %v, esperado %v", x.metric, x.labels, got, x.want)
		}
	}
	if has(items, oracle.CollectorRoutines, "db_routine_last_run_ok", routine("FREEPDB1", "DBMS_JOB$_21")) {
		t.Error("rotina que nunca rodou não tem resultado")
	}
}

// Sem backup, sem standby e sem rotina: cada um diz isso, sem inventar.
func TestContinuityNothingFound(t *testing.T) {
	_, items := collectAll(t, "oracle19c_noncdb_ok.json")
	if got := find(t, items, oracle.CollectorRMAN, "db_backup_recorded", db("ORCL")); got != 0 {
		t.Errorf("recorded = %v", got)
	}
	if got := find(t, items, oracle.CollectorRMAN, "db_backup_age_ms", db("ORCL")); got != 35*86400e3 {
		t.Errorf("idade sem backup: %v", got)
	}
	if has(items, oracle.CollectorRMAN, "db_backup_log_age_ms", db("ORCL")) {
		t.Error("NOARCHIVELOG não tem backup de log")
	}
	if got := find(t, items, oracle.CollectorStandby, "db_standby_count", nil); got != 0 {
		t.Errorf("standby: %v", got)
	}
	if got := find(t, items, oracle.CollectorRoutines, "db_routine_count", db("ORCL")); got != 0 {
		t.Errorf("rotinas: %v", got)
	}
}

// Banco cadastrado antes da permissão nova: desligado com o GRANT exato, sem falha e com o resto coletado.
func TestContinuityWithoutNewGrants(t *testing.T) {
	c, items := collectAll(t, "oracle19c_old_grants.json")
	st := statuses(c)
	for id, view := range map[string]string{oracle.CollectorRMAN: "V_$BACKUP_SET_DETAILS", oracle.CollectorStandby: "V_$ARCHIVE_DEST_STATUS",
		oracle.CollectorRoutines: "CDB_SCHEDULER_JOB_RUN_DETAILS"} {
		s := st[id]
		if s.State != oracle.StateDisabled || s.ErrorCode != oracle.CodeOptionalGrantMissing || !strings.Contains(s.ErrorMessage, "GRANT SELECT ON SYS."+view+" TO") {
			t.Errorf("%s: %+v", id, s)
		}
		if has(items, id, "db_collector_up", nil) {
			t.Errorf("%s desligado não envia amostra", id)
		}
	}
	if st["oracle.tablespaces"].State != oracle.StateOK {
		t.Errorf("tablespaces: %+v", st["oracle.tablespaces"])
	}
}

func TestContinuityOnStandby(t *testing.T) {
	c, items := collectAll(t, "oracle19c_standby.json")
	// 10 min 5 s de atraso, mais 5 s desde o último dado recebido.
	if got := find(t, items, oracle.CollectorStandby, "db_standby_lag_ms", map[string]string{"standby": "ORCL_DR"}); got != 610e3 {
		t.Errorf("defasagem: %v", got)
	}
	if has(items, oracle.CollectorRMAN, "db_backup_recorded", db("ORCL")) {
		t.Error("no standby, histórico vazio não quer dizer sem backup")
	}
	if s := statuses(c)[oracle.CollectorRoutines]; s.State != oracle.StateDisabled || s.ErrorCode != oracle.CodeRoutinesOnStandby {
		t.Errorf("rotinas: %+v", s)
	}
}
