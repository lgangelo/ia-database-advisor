//go:build unix

package backupjobs

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const ref = "5d1c3b2a-0f9e-4d8c-8b7a-6e5f4d3c2b1a"

var t0 = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

func newJob(t *testing.T) (string, Job) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "backups")
	j := Job{Name: "noturno", InstanceRef: ref, IntervalSeconds: 86400, RegisteredAt: t0, UID: os.Getuid()}
	if err := Add(root, j, os.Getgid()); err != nil {
		t.Fatal(err)
	}
	return root, j
}

func values(t *testing.T, root string, now time.Time) map[string]float64 {
	t.Helper()
	rs, err := Read(root, now)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]float64{}
	for _, s := range Samples(rs, ref, now) {
		if len(s.Labels) != 1 || s.Labels["routine"] != "noturno" {
			t.Errorf("rótulos: %v", s.Labels)
		}
		out[s.Name] = s.Value
	}
	return out
}

func check(t *testing.T, got map[string]float64, recorded float64, age time.Duration, ok float64) {
	t.Helper()
	if got["db_backup_recorded"] != recorded || got["db_backup_age_ms"] != float64(age.Milliseconds()) ||
		got["db_backup_last_run_ok"] != ok || got["db_backup_interval_ms"] != 86_400_000 {
		t.Errorf("métricas: %v (esperado %v, %v, %v)", got, recorded, age, ok)
	}
}

func TestLifecycle(t *testing.T) {
	root, j := newJob(t)
	check(t, values(t, root, t0.Add(time.Hour)), 0, time.Hour, 1) // nunca rodou: conta do cadastro

	if err := Start(root, j.Name, t0.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := Finish(root, j.Name, t0.Add(3*time.Hour), 0); err != nil {
		t.Fatal(err)
	}
	check(t, values(t, root, t0.Add(5*time.Hour)), 1, 2*time.Hour, 1)

	// Falhou depois: o último sucesso continua contando e a falha aparece, mesmo com outra rodando.
	if err := Finish(root, j.Name, t0.Add(6*time.Hour), 2); err != nil {
		t.Fatal(err)
	}
	if err := Start(root, j.Name, t0.Add(7*time.Hour)); err != nil {
		t.Fatal(err)
	}
	check(t, values(t, root, t0.Add(8*time.Hour)), 1, 5*time.Hour, 0)

	fi, err := os.Stat(statePath(root, j.Name))
	if err != nil || fi.Mode().Perm() != 0o644 {
		t.Errorf("o serviço precisa ler o resultado: %v %v", fi, err)
	}
	if rs, err := Read(root, t0.Add(8*time.Hour)); err != nil || len(Samples(rs, "outro", t0)) != 0 {
		t.Errorf("rotina de outro banco: %v", err)
	}
	if removed, err := Remove(root, j.Name); err != nil || !removed {
		t.Errorf("remove: %v %v", removed, err)
	}
	if rs, err := Read(root, t0); err != nil || len(rs) != 0 {
		t.Errorf("depois de remover: %v %v", rs, err)
	}
}

func TestAddRefusals(t *testing.T) {
	root, j := newJob(t)
	if err := Add(root, j, os.Getgid()); err == nil || !strings.Contains(err.Error(), "já existe") {
		t.Errorf("repetida: %v", err)
	}
	for _, name := range []string{"", "../x", "A", "com espaço", strings.Repeat("a", 41), "-x"} {
		bad := j
		bad.Name = name
		if Add(root, bad, os.Getgid()) == nil {
			t.Errorf("nome %q deveria ser recusado", name)
		}
	}
	bad := j
	bad.Name, bad.IntervalSeconds = "outra", 5
	if Add(root, bad, os.Getgid()) == nil {
		t.Error("intervalo curto demais deveria ser recusado")
	}
	if Start(root, "desconhecida", t0) == nil {
		t.Error("rotina sem cadastro não grava")
	}
}

// O que não dá para confiar é erro (coletor em falha), nunca "em dia".
func TestUntrustedState(t *testing.T) {
	for name, change := range map[string]func(string) error{
		"link": func(p string) error {
			other := p + ".outro"
			if err := os.WriteFile(other, []byte(`{}`), 0o644); err != nil {
				return err
			}
			return os.Symlink(other, p)
		},
		"json":  func(p string) error { return os.WriteFile(p, []byte(`{"exit`), 0o644) },
		"pasta": func(p string) error { return os.Mkdir(p, 0o755) },
		"grande": func(p string) error {
			return os.WriteFile(p, []byte(strings.Repeat(" ", maxFileSize+1)), 0o644)
		},
		"futuro": func(p string) error {
			return os.WriteFile(p, []byte(`{"finishedAt":"2030-01-01T00:00:00Z","lastSuccessAt":"2030-01-01T00:00:00Z"}`), 0o644)
		},
	} {
		t.Run(name, func(t *testing.T) {
			root, j := newJob(t)
			if err := change(statePath(root, j.Name)); err != nil {
				t.Fatal(err)
			}
			if rs, err := Read(root, t0); err == nil {
				t.Errorf("deveria ser erro: %+v", rs)
			}
		})
	}
	if rs, err := Read(filepath.Join(t.TempDir(), "nada"), t0); err != nil || len(rs) != 0 {
		t.Errorf("sem a pasta não há rotina: %v %v", rs, err)
	}
}
