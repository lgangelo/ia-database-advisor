package oracle

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/sijms/go-ora/v2/network"
)

func TestApplyLag(t *testing.T) {
	for _, x := range []struct {
		value, computed, datum string
		want                   time.Duration
		ok                     bool
	}{
		{"+00 00:00:00", "", "", 0, true},
		{"+01 02:03:04", "", "", 26*time.Hour + 3*time.Minute + 4*time.Second, true},
		{"+00 00:01:00.000", "12/21/2026 12:00:00", "12/21/2026 11:00:00", time.Hour + time.Minute, true},
		{"+00 00:01:00", "ilegível", "12/21/2026 11:00:00", time.Minute, true},
		{"", "", "", 0, false},
		{"desconhecido", "", "", 0, false},
	} {
		if got, ok := applyLag(x.value, x.computed, x.datum); got != x.want || ok != x.ok {
			t.Errorf("%q: %v %v", x.value, got, ok)
		}
	}
}

func TestUnrecordedAge(t *testing.T) {
	for _, x := range []struct {
		keep any
		age  float64
		want float64 // dias
	}{
		{"7", 100 * 86400, 7}, {"0", 100 * 86400, 2}, {nil, 100 * 86400, 2}, {"365", 100 * 86400, 35}, {"7", 86400, 1},
	} {
		got, err := unrecordedAge(Row{"db_age_s": x.age, "keep_days": x.keep})
		if err != nil || got != x.want*86400e3 {
			t.Errorf("%+v: %v %v", x, got, err)
		}
	}
}

// Com banco de reserva, histórico vazio no principal não prova falta de backup.
func TestRMANUnknownWithStandby(t *testing.T) {
	row := func(kind string) Row {
		return Row{"database": "ORCL", "log_mode": "ARCHIVELOG", "db_age_s": 8640000.0, "keep_days": "7", "standby_dests": 1.0,
			"kind": kind, "failed_24h": 0.0, "gap_count": 0.0}
	}
	got, err := normRMAN([]Row{row("data"), row("log")}, rolePrimary)
	if err != nil || len(got) != 0 {
		t.Errorf("%+v %v", got, err)
	}
}

func TestStandbyKeepsBestDestination(t *testing.T) {
	got, err := normStandby([]Row{{"standby": "DR", "dest_ok": 1.0, "lag_s": 5.0}, {"standby": "DR", "dest_ok": 0.0, "lag_s": 90.0}})
	if err != nil || len(got) != 3 || got[1].Value != 5000 || got[2].Value != 1 {
		t.Errorf("%+v %v", got, err)
	}
}

type slowQuerier struct{ calls int }

func (q *slowQuerier) Query(context.Context, string) ([]Row, error) {
	q.calls++
	return nil, &network.OracleError{ErrCode: 1013}
}

// Consulta lenta demais: desliga com o motivo e não repete a cada ciclo.
func TestSlowOptionalCollectorRests(t *testing.T) {
	q := &slowQuerier{}
	clock := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	c, err := New(Options{InstanceRef: "x", Querier: q, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Now: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	caps := Capabilities{AnyDictionary: true, Role: rolePrimary}
	run := func() { c.optional(context.Background(), CollectorRMAN, CollectorRMAN, caps, normStandby) }
	run()
	run()
	for _, s := range c.Statuses() {
		if s.Collector == CollectorRMAN && (s.State != StateDisabled || s.ErrorCode != CodeQueryTooSlow) {
			t.Errorf("%+v", s)
		}
	}
	if q.calls != 1 {
		t.Errorf("consultas: %d", q.calls)
	}
	clock = clock.Add(slowRetry)
	if run(); q.calls != 2 {
		t.Errorf("deveria tentar de novo: %d", q.calls)
	}
}
