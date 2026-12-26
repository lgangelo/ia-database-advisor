package postgresql_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"advisor/agent/internal/backupjobs"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/postgresql/postgresqltest"
)

func TestBackupRoutines(t *testing.T) {
	job := backupjobs.Job{Name: "noturno", InstanceRef: ref, IntervalSeconds: 86400, RegisteredAt: t0.Add(-time.Hour)}
	other := job
	other.InstanceRef = "outro"
	for _, c := range []struct {
		name, state, code string
		list              []backupjobs.Reading
		err               error
	}{
		{name: "com rotina", state: postgresql.StateOK, list: []backupjobs.Reading{{Job: job}}},
		{name: "rotina de outro banco", state: postgresql.StateDisabled, code: collect.CodeBackupNotConfigured, list: []backupjobs.Reading{{Job: other}}},
		{name: "ilegível", state: postgresql.StateError, code: collect.CodeBackupUnreadable, err: errors.New("x")},
	} {
		t.Run(c.name, func(t *testing.T) {
			r, err := postgresqltest.Load("testdata/postgresql17_ok.json")
			if err != nil {
				t.Fatal(err)
			}
			col, err := postgresql.New(postgresql.Options{InstanceRef: ref, Querier: r, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
				Now: func() time.Time { return t0 }, Backups: func() ([]backupjobs.Reading, error) { return c.list, c.err }})
			if err != nil {
				t.Fatal(err)
			}
			items := col.CollectSlow(context.Background())
			assertCatalog(t, items)
			for _, s := range col.Statuses() {
				if s.Collector == postgresql.CollectorBackups && (s.State != c.state || s.ErrorCode != c.code) {
					t.Errorf("estado: %+v", s)
				}
			}
			label := map[string]string{"routine": "noturno"}
			if c.state == postgresql.StateOK && find(t, items, postgresql.CollectorBackups, "db_backup_age_ms", label) != 3_600_000 {
				t.Error("sem execução, a idade conta desde o cadastro")
			}
			if c.state == postgresql.StateDisabled && has(items, postgresql.CollectorBackups, "db_collector_up", nil) {
				t.Error("desligado não envia item")
			}
		})
	}
}
