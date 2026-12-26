// Package backupjobs acompanha backups feitos por script (P-36, T-135): a pessoa põe
// "advisor-agent backup run <rotina> --" na frente do comando do cron e o agente fica sabendo
// quando a rotina terminou e se deu certo.
//
// Em disco, uma pasta por rotina:
//
//	<raiz>/<rotina>/job.json        cadastro; do root, só leitura para os outros
//	<raiz>/<rotina>/run/state.json  resultado; a pasta run é do usuário que faz o backup
//
// Assim, quem roda o backup grava o próprio resultado e mais nada, e o serviço do agente (outro
// usuário, sem privilégio) só lê. Nunca são gravados a linha de comando, a saída nem caminhos.
package backupjobs

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// DefaultDir é a raiz das rotinas, fora da pasta de dados do agente (que é 0700).
const DefaultDir = "/var/lib/advisor-agent-backups"

// DirEnv troca a raiz (testes).
const DirEnv = "ADVISOR_AGENT_BACKUPS_DIR"

const (
	// MaxJobs é o teto de rotinas por servidor.
	MaxJobs = 50
	// MinInterval e MaxInterval limitam o intervalo esperado entre execuções.
	MinInterval = time.Minute
	MaxInterval = 366 * 24 * time.Hour

	maxFileSize = 4096
	// maxClockSkew: resultado mais no futuro que isto não é confiável (relógio mudou).
	maxClockSkew = 10 * time.Minute
)

var nameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}$`)

// ValidName diz se o nome serve para uma rotina (vira pasta e rótulo da métrica).
func ValidName(name string) bool { return nameRe.MatchString(name) }

// Dir devolve a raiz das rotinas.
func Dir() string {
	if d := os.Getenv(DirEnv); d != "" {
		return d
	}
	return DefaultDir
}

// Job é o cadastro de uma rotina de backup.
type Job struct {
	Name            string    `json:"name"`
	InstanceRef     string    `json:"instanceRef"`
	IntervalSeconds int64     `json:"intervalSeconds"` // maior espera normal entre duas execuções
	RegisteredAt    time.Time `json:"registeredAt"`
	UID             int       `json:"uid"` // usuário que roda o backup
}

// Interval é o intervalo esperado entre execuções.
func (j Job) Interval() time.Duration { return time.Duration(j.IntervalSeconds) * time.Second }

// State é o resultado gravado por "backup run".
type State struct {
	StartedAt     time.Time `json:"startedAt"`
	FinishedAt    time.Time `json:"finishedAt"` // zero = nunca terminou
	ExitCode      int       `json:"exitCode"`   // da última execução terminada
	LastSuccessAt time.Time `json:"lastSuccessAt"`
}

// Reading junta o cadastro e o último resultado.
type Reading struct {
	Job   Job
	State State
}

func jobPath(root, name string) string   { return filepath.Join(root, name, "job.json") }
func runDir(root, name string) string    { return filepath.Join(root, name, "run") }
func statePath(root, name string) string { return filepath.Join(runDir(root, name), "state.json") }

// Add cadastra a rotina e entrega a pasta run ao usuário do backup. Precisa de root.
func Add(root string, j Job, gid int) error {
	switch {
	case !ValidName(j.Name):
		return errors.New("nome inválido: use minúsculas, números, - e _ (até 40), começando por letra ou número")
	case j.InstanceRef == "":
		return errors.New("falta o banco da rotina")
	case j.Interval() < MinInterval || j.Interval() > MaxInterval:
		return errors.New("intervalo fora do limite (1 minuto a 366 dias)")
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	// O umask de quem chama não pode esconder a raiz do serviço do agente.
	if err := os.Chmod(root, 0o755); err != nil {
		return err
	}
	names, err := list(root)
	if err != nil {
		return err
	}
	if len(names) >= MaxJobs {
		return fmt.Errorf("limite de %d rotinas por servidor", MaxJobs)
	}
	dir := filepath.Join(root, j.Name)
	if err := os.Mkdir(dir, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("a rotina %s já existe", j.Name)
		}
		return err
	}
	if err := fill(root, j, gid); err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	return nil
}

func fill(root string, j Job, gid int) error {
	run := runDir(root, j.Name)
	if err := os.Chmod(filepath.Join(root, j.Name), 0o755); err != nil {
		return err
	}
	if err := os.Mkdir(run, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(run, 0o755); err != nil {
		return err
	}
	if err := writeJSON(jobPath(root, j.Name), j); err != nil {
		return err
	}
	return chown(run, j.UID, gid)
}

// Remove apaga o cadastro da rotina.
func Remove(root, name string) (bool, error) {
	if !ValidName(name) {
		return false, nil
	}
	dir := filepath.Join(root, name)
	if _, err := os.Lstat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return true, os.RemoveAll(dir)
}

// list devolve os nomes das rotinas, em ordem. Sem a raiz, não há rotinas.
func list(root string) ([]string, error) {
	es, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range es {
		if e.IsDir() && ValidName(e.Name()) {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out, nil
}

// Read lê todas as rotinas. Uma rotina ilegível é erro: "não sei" nunca pode virar "em dia".
func Read(root string, now time.Time) ([]Reading, error) {
	names, err := list(root)
	if err != nil {
		return nil, err
	}
	out := make([]Reading, 0, len(names))
	for _, n := range names {
		r, err := readOne(root, n, now)
		if err != nil {
			return nil, fmt.Errorf("rotina %s: %w", n, err)
		}
		out = append(out, r)
	}
	return out, nil
}

func readOne(root, name string, now time.Time) (Reading, error) {
	var r Reading
	if err := readJSON(jobPath(root, name), &r.Job, nil); err != nil {
		return r, fmt.Errorf("cadastro ilegível: %w", err)
	}
	r.Job.Name = name
	owner := r.Job.UID
	err := readJSON(statePath(root, name), &r.State, &owner)
	if errors.Is(err, os.ErrNotExist) {
		return r, nil // nunca rodou
	}
	if err != nil {
		return r, fmt.Errorf("resultado ilegível: %w", err)
	}
	limit := now.Add(maxClockSkew)
	if r.State.FinishedAt.After(limit) || r.State.LastSuccessAt.After(limit) {
		return r, errors.New("resultado com data no futuro (o relógio do servidor mudou?)")
	}
	return r, nil
}

// readJSON lê um arquivo pequeno sem seguir link. owner != nil exige que o dono seja ele ou root.
func readJSON(path string, v any, owner *int) error {
	f, err := openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() || fi.Size() > maxFileSize {
		return errors.New("não é um arquivo comum ou é grande demais")
	}
	if owner != nil && !ownedBy(fi, *owner) {
		return errors.New("arquivo de outro usuário")
	}
	b, err := io.ReadAll(io.LimitReader(f, maxFileSize))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

// writeJSON troca o arquivo de uma vez: quem lê vê o conteúdo antigo ou o novo, nunca metade.
func writeJSON(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	_, err = f.Write(append(b, '\n'))
	if err == nil {
		err = f.Chmod(0o644) // o serviço do agente é outro usuário
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

// Start registra o começo de uma execução, guardando o resultado da anterior.
func Start(root, name string, at time.Time) error {
	return update(root, name, func(s *State) { s.StartedAt = at.UTC() })
}

// Finish registra o fim de uma execução.
func Finish(root, name string, at time.Time, exitCode int) error {
	return update(root, name, func(s *State) {
		s.FinishedAt, s.ExitCode = at.UTC(), exitCode
		if exitCode == 0 {
			s.LastSuccessAt = at.UTC()
		}
	})
}

func update(root, name string, change func(*State)) error {
	if !ValidName(name) {
		return errors.New("nome de rotina inválido")
	}
	if _, err := os.Stat(jobPath(root, name)); err != nil {
		return errors.New("rotina não cadastrada (sudo /opt/advisor-agent/bin/advisor-agent backup setup)")
	}
	var s State
	// Resultado anterior estragado não impede gravar o novo.
	if err := readJSON(statePath(root, name), &s, nil); err != nil {
		s = State{}
	}
	change(&s)
	return writeJSON(statePath(root, name), s)
}

// Samples converte as rotinas de um banco em métricas. Sem nenhum sucesso, a idade conta desde o
// cadastro.
func Samples(rs []Reading, instanceRef string, now time.Time) []payload.TelemetrySample {
	var out []payload.TelemetrySample
	for _, r := range rs {
		if r.Job.InstanceRef != instanceRef {
			continue
		}
		since, recorded, ok := r.Job.RegisteredAt, 0.0, 1.0
		if !r.State.LastSuccessAt.IsZero() {
			since, recorded = r.State.LastSuccessAt, 1
		}
		if !r.State.FinishedAt.IsZero() && r.State.ExitCode != 0 {
			ok = 0
		}
		add := func(name string, v float64) {
			out = append(out, collect.Sample(name, v, map[string]string{"routine": r.Job.Name}))
		}
		add("db_backup_recorded", recorded)
		add("db_backup_age_ms", float64(max(now.Sub(since), 0).Milliseconds()))
		add("db_backup_interval_ms", float64(r.Job.Interval().Milliseconds()))
		add("db_backup_last_run_ok", ok)
	}
	return out
}
