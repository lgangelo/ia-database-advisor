package backupjobs

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMaxGap(t *testing.T) {
	const day = 24 * time.Hour
	for schedule, want := range map[string]time.Duration{
		"0 2 * * *":       day,
		"@daily":          day,
		"*/15 * * * *":    15 * time.Minute,
		"0 */6 * * *":     6 * time.Hour,
		"0 8-18/2 * * *":  14 * time.Hour,
		"30 1 * * 1-5":    3 * day, // fim de semana
		"0 3 * * 0":       7 * day,
		"0 3 * * 7":       7 * day,
		"0 3 * * sun,WED": 4 * day,
		"0 0 1 * *":       31 * day,
		"0 0 1 * 1":       7 * day, // dia 1 ou segunda-feira
		"5 4 */1 * *":     day,
	} {
		if got, err := MaxGap(schedule); err != nil || got != want {
			t.Errorf("%q: %v %v, esperado %v", schedule, got, err, want)
		}
	}
	for _, bad := range []string{"", "@reboot", "61 * * * *", "* * *", "5-1 * * * *", "*/0 * * * *", "0 0 31 2 *", "x * * * *"} {
		if got, err := MaxGap(bad); err == nil {
			t.Errorf("%q deveria ser recusado, veio %v", bad, got)
		}
	}
}

func put(t *testing.T, root, name, text string) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDiscoverCron(t *testing.T) {
	root := t.TempDir()
	put(t, root, "etc/crontab", "SHELL=/bin/bash\n# pg_dump comentado\n30 1 * * * postgres pg_dump erp -Fc -f /b/erp.dump\n17 * * * * root run-parts /etc/cron.hourly\n")
	put(t, root, "etc/cron.d/oracle", "0 3 * * 0 oracle /u01/scripts/noite.sh >> /var/log/n.log 2>&1\n@reboot oracle rman target /\n")
	put(t, root, "u01/scripts/noite.sh", "#!/bin/bash\nexpdp system/segredo full=y\n")
	put(t, root, "var/spool/cron/postgres", "0 4 * * * /opt/bkp_site.sh\n0 5 * * * find /backup -mtime +7 -delete\n"+
		"0 6 * * * /opt/advisor-agent/bin/advisor-agent backup run x -- pg_dump x\n")
	put(t, root, "var/spool/cron/crontabs/maria", "0 7 * * 1-5 /home/maria/relatorio.sh\n")

	got := DiscoverCron(root)
	want := []struct {
		user, engine string
		interval     time.Duration
		tracked      bool
	}{
		{"postgres", "postgresql", 24 * time.Hour, false},
		{"oracle", "oracle", 7 * 24 * time.Hour, false},
		{"postgres", "", 24 * time.Hour, false},
		{"postgres", "postgresql", 24 * time.Hour, true},
	}
	if len(got) != len(want) {
		t.Fatalf("achados: %+v", got)
	}
	for i, w := range want {
		g := got[i]
		if g.User != w.user || g.Engine != w.engine || g.Interval != w.interval || g.Tracked != w.tracked {
			t.Errorf("%d: %+v, esperado %+v", i, g, w)
		}
	}
	if got[1].Command != "/u01/scripts/noite.sh >> /var/log/n.log 2>&1" || got[1].Schedule != "0 3 * * 0" {
		t.Errorf("linha: %+v", got[1])
	}
	if n := DiscoverCron(t.TempDir()); len(n) != 0 {
		t.Errorf("sem cron: %+v", n)
	}
}

func TestWrap(t *testing.T) {
	for command, want := range map[string]string{
		"/opt/b.sh >> /var/log/b.log 2>&1": "A backup run n -- /opt/b.sh >> /var/log/b.log 2>&1",
		"pg_dump 'a;b' -f x":               "A backup run n -- pg_dump 'a;b' -f x",
		"pg_dump erp | gzip > /b/erp.gz":   "A backup run n -- /bin/bash -o pipefail -c 'pg_dump erp | gzip > /b/erp.gz'",
		"cd /b && ./dump.sh 'erp'":         `A backup run n -- /bin/bash -o pipefail -c 'cd /b && ./dump.sh '\''erp'\'''`,
		"PGPORT=5433 pg_dump erp":          "A backup run n -- /bin/bash -o pipefail -c 'PGPORT=5433 pg_dump erp'",
		"cd /b":                            "A backup run n -- /bin/bash -o pipefail -c 'cd /b'",
	} {
		if got := Wrap("A", "n", command); got != want {
			t.Errorf("%s\n veio %s\n era  %s", command, got, want)
		}
	}
}

func TestSuggestName(t *testing.T) {
	used := map[string]bool{}
	for _, c := range []struct{ command, want string }{
		{"/opt/scripts/Backup_ERP.sh diario", "backup_erp"},
		{"/outro/backup_erp.sh", "backup_erp-2"},
		{"/usr/bin/pg_dump erp", "pg_dump"},
		{"/opt/x --password=backup123 a:backup9@h /opt/noite.sh", "noite"},
		{"/opt/cópia backup", "backup"},
	} {
		got := SuggestName(c.command, used)
		if got != c.want || !ValidName(got) {
			t.Errorf("%s: %q, esperado %q", c.command, got, c.want)
		}
		used[got] = true
	}
}
