// Package consent guarda, no servidor do cliente, a autorização para enviar o texto das consultas
// de um banco (D-25, T-176).
//
// Só o comando "advisor-agent db query-text on", rodado neste servidor, cria a autorização, com um
// id aleatório. A plataforma pode reconhecê-la ou revogá-la, nunca criá-la: ela não sabe o id antes
// de recebê-lo daqui, e o agente só envia textos com a autorização local presente.
//
// Um arquivo por banco no diretório de dados. Assim o comando e o serviço nunca regravam a
// autorização de outro banco: desligar um não pode ser desfeito por uma gravação simultânea.
package consent

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"advisor/agent/internal/credentials"
	"advisor/agent/internal/payload"
)

const fileVersion = 1

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Consent é a autorização de um banco.
type Consent struct {
	Version     int       `json:"version"`
	InstanceRef string    `json:"instanceRef"`
	ID          string    `json:"consentId"`
	EnabledAt   time.Time `json:"enabledAt"`
	// Target é o servidor de banco autorizado: se o cadastro passar a apontar para outro, a
	// autorização deixa de valer.
	Target string `json:"target"`
}

// Store lê e grava as autorizações.
type Store struct{ dir string }

// Open aponta para o diretório de dados do agente (não cria nada).
func Open(dataDir string) *Store { return &Store{dir: dataDir} }

// Target identifica para onde o cadastro aponta. Trocar só a senha ou o login não muda o alvo.
func Target(e credentials.Entry) string {
	return fmt.Sprintf("%s|%s|%d|%s|%s|%s", e.Engine, strings.ToLower(e.Host), e.Port,
		strings.ToLower(e.Instance), e.Database, strings.ToLower(e.Service))
}

func (s *Store) path(ref string) (string, error) {
	ref = strings.ToLower(ref)
	if !uuidRe.MatchString(ref) { // o ref vira nome de arquivo
		return "", fmt.Errorf("instance-ref inválido: %q", ref)
	}
	return filepath.Join(s.dir, "query-text-"+ref+".json"), nil
}

// Get devolve a autorização do banco para este alvo. nil = desligado: sem arquivo, arquivo
// adulterado ou autorização dada para outro servidor. Erro só quando não deu para ler.
func (s *Store) Get(ref, target string) (*Consent, error) {
	path, err := s.path(ref)
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("ler a autorização do texto das consultas: %w", err)
	}
	var c Consent
	if json.Unmarshal(b, &c) != nil || c.Version != fileVersion || !strings.EqualFold(c.InstanceRef, ref) ||
		!uuidRe.MatchString(c.ID) || c.EnabledAt.IsZero() || c.Target != target {
		return nil, nil
	}
	return &c, nil
}

// Enable liga o envio para o banco. created = false: já estava ligado (nada muda).
func (s *Store) Enable(ref, target string, now time.Time) (c Consent, created bool, err error) {
	cur, err := s.Get(ref, target)
	if err != nil {
		return Consent{}, false, err
	}
	if cur != nil {
		return *cur, false, nil
	}
	id, err := payload.NewID(now)
	if err != nil {
		return Consent{}, false, err
	}
	c = Consent{Version: fileVersion, InstanceRef: strings.ToLower(ref), ID: id, EnabledAt: now.UTC().Truncate(time.Millisecond), Target: target}
	return c, true, s.write(c)
}

// Disable apaga a autorização. false = não havia.
func (s *Store) Disable(ref string) (bool, error) {
	path, err := s.path(ref)
	if err != nil {
		return false, err
	}
	err = os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func (s *Store) write(c Consent) error {
	path, err := s.path(c.InstanceRef)
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".query-text-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	err = giveToOwner(tmp, s.dir)
	if err == nil {
		_, err = tmp.Write(append(b, '\n'))
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("gravar a autorização do texto das consultas: %w", err)
	}
	return os.Rename(name, path)
}
