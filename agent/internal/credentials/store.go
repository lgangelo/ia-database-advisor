// Package credentials guarda localmente as credenciais dos bancos monitorados (E09-22).
//
// Arquivo <dataDir>/databases.json com uma entrada por instância. A senha nunca fica em texto
// puro num arquivo legível por outros usuários:
//   - Windows: cifrada com DPAPI no escopo da máquina (o serviço do agente roda com outra conta
//     que não a de quem executou "db add") e arquivo com ACL só para SYSTEM, Administradores, quem rodou "db add" e (leitura)
//     a conta virtual do serviço NT SERVICE\AdvisorAgent;
//   - Linux: cifrada com AES-256-GCM e a chave local credentials.key, em arquivo separado (T-93);
//     os dois arquivos 0600 (diretório 0700) do usuário do agente; quando "db add" roda como
//     root, passam para o dono do diretório de dados.
//
// A senha transita como logging.Secret: não sai em log, fmt nem JSON (o campo é gravado só pelo
// formato próprio do arquivo).
package credentials

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"advisor/agent/internal/logging"
)

// FileName é o nome do arquivo dentro do diretório de dados.
const FileName = "databases.json"

const fileVersion = 1

// Entry é um banco monitorado.
type Entry struct {
	InstanceRef string `json:"instanceRef"`
	Name        string `json:"name"`
	Engine      string `json:"engine"`
	Host        string `json:"host"`
	Port        int    `json:"port,omitempty"`
	Instance    string `json:"instance,omitempty"` // SQL Server: instância nomeada
	Database    string `json:"database,omitempty"` // PostgreSQL: banco da conexão
	Service     string `json:"service,omitempty"`  // Oracle: service name
	User        string `json:"user"`
	// Auth: "" (login e senha) ou AuthWindows (autenticação integrada do Windows, SQL Server).
	Auth                   string         `json:"auth,omitempty"`
	Password               logging.Secret `json:"-"`
	Encrypt                string         `json:"encrypt,omitempty"`
	TrustServerCertificate bool           `json:"trustServerCertificate,omitempty"`
	SSLMode                string         `json:"sslMode,omitempty"` // PostgreSQL: sslmode; Oracle: tls (disable, require, verify-full)
	IntervalSeconds        int            `json:"intervalSeconds"`
	AddedAt                time.Time      `json:"addedAt"`
}

// Interval devolve o intervalo de coleta.
func (e Entry) Interval() time.Duration { return time.Duration(e.IntervalSeconds) * time.Second }

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// AuthWindows: autenticação integrada do Windows (SSPI), sem login nem senha guardados.
const AuthWindows = "windows"

// Limites do intervalo de coleta (AGENT_LIMITS do contrato).
const (
	MinIntervalSeconds = 15
	MaxIntervalSeconds = 3600
)

// Validate confere os campos da entrada.
func (e Entry) Validate() error {
	switch {
	case !uuidRe.MatchString(e.InstanceRef):
		return fmt.Errorf("instance-ref deve ser o UUID do banco cadastrado na plataforma, recebido %q", e.InstanceRef)
	case e.Engine != "sqlserver" && e.Engine != "postgresql" && e.Engine != "oracle":
		return fmt.Errorf("engine %q ainda não suportada por este agente (disponíveis: sqlserver, postgresql, oracle)", e.Engine)
	case e.IntervalSeconds < MinIntervalSeconds || e.IntervalSeconds > MaxIntervalSeconds:
		return fmt.Errorf("intervalo de coleta deve ficar entre %d s e %d s", MinIntervalSeconds, MaxIntervalSeconds)
	case e.Auth != "" && e.Auth != AuthWindows:
		return fmt.Errorf("autenticação %q desconhecida (use sql ou windows)", e.Auth)
	case e.Auth == AuthWindows && e.Engine != "sqlserver":
		return errors.New("autenticação integrada do Windows só existe para SQL Server")
	case e.Auth == AuthWindows && (e.Host == "" || e.User != "" || !e.Password.Empty()):
		return errors.New("com autenticação integrada do Windows, informe o servidor e nada de login ou senha")
	case e.Auth == AuthWindows:
	case e.Host == "" || e.User == "" || e.Password.Empty():
		return errors.New("servidor, login e senha são obrigatórios")
	}
	return nil
}

// sealedSecret é a senha como fica no arquivo.
type sealedSecret struct {
	Scheme string `json:"scheme"` // dpapi-machine (Windows), aes256gcm-keyfile (Linux; file-0600 legado) ou none (autenticação integrada)
	Data   string `json:"data"`
}

// schemeNone: entrada sem senha (autenticação integrada do Windows).
const schemeNone = "none"

type fileEntry struct {
	Entry
	Secret sealedSecret `json:"password"`
}

type fileFormat struct {
	Version   int         `json:"version"`
	Databases []fileEntry `json:"databases"`
}

// Store lê e grava o arquivo de credenciais.
type Store struct {
	dir  string
	path string
}

// Open aponta para o arquivo dentro do diretório de dados (não cria nada ainda).
func Open(dataDir string) *Store {
	return &Store{dir: dataDir, path: filepath.Join(dataDir, FileName)}
}

// Path devolve o caminho do arquivo.
func (s *Store) Path() string { return s.path }

// List devolve todas as entradas, com a senha já aberta, em ordem de nome.
func (s *Store) List() ([]Entry, error) {
	f, err := s.read()
	if err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(f.Databases))
	for _, fe := range f.Databases {
		if fe.Auth == AuthWindows && fe.Secret.Scheme == schemeNone {
			out = append(out, fe.Entry)
			continue
		}
		pw, err := unseal(s.dir, fe.InstanceRef, fe.Secret)
		if err != nil {
			return nil, fmt.Errorf("credencial de %s ilegível: %w", fe.InstanceRef, err)
		}
		e := fe.Entry
		e.Password = logging.NewSecret(pw)
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Get devolve a entrada de uma instância.
func (s *Store) Get(instanceRef string) (Entry, bool, error) {
	all, err := s.List()
	if err != nil {
		return Entry{}, false, err
	}
	for _, e := range all {
		if e.InstanceRef == instanceRef {
			return e, true, nil
		}
	}
	return Entry{}, false, nil
}

// Put grava (ou substitui) a entrada da instância.
func (s *Store) Put(e Entry) error {
	if err := e.Validate(); err != nil {
		return err
	}
	f, err := s.read()
	if err != nil {
		return err
	}
	if err := s.upgradeLegacy(&f); err != nil {
		return err
	}
	sealed := sealedSecret{Scheme: schemeNone}
	if e.Auth != AuthWindows {
		if sealed, err = seal(s.dir, e.InstanceRef, e.Password.Reveal()); err != nil {
			return fmt.Errorf("proteger a senha: %w", err)
		}
	}
	fe := fileEntry{Entry: e, Secret: sealed}
	replaced := false
	for i := range f.Databases {
		if f.Databases[i].InstanceRef == e.InstanceRef {
			f.Databases[i] = fe
			replaced = true
		}
	}
	if !replaced {
		f.Databases = append(f.Databases, fe)
	}
	return s.write(f)
}

// Remove apaga a entrada da instância. false = não existia.
func (s *Store) Remove(instanceRef string) (bool, error) {
	f, err := s.read()
	if err != nil {
		return false, err
	}
	kept := f.Databases[:0]
	found := false
	for _, fe := range f.Databases {
		if fe.InstanceRef == instanceRef {
			found = true
			continue
		}
		kept = append(kept, fe)
	}
	if !found {
		return false, nil
	}
	f.Databases = kept
	if err := s.upgradeLegacy(&f); err != nil {
		return false, err
	}
	return true, s.write(f)
}

// upgradeLegacy recifra as senhas gravadas em claro pelas primeiras versões no Linux.
func (s *Store) upgradeLegacy(f *fileFormat) error {
	for i := range f.Databases {
		fe := &f.Databases[i]
		if fe.Secret.Scheme != schemeLegacyPlain {
			continue
		}
		sealed, err := seal(s.dir, fe.InstanceRef, fe.Secret.Data)
		if err != nil {
			return fmt.Errorf("proteger a senha de %s: %w", fe.InstanceRef, err)
		}
		fe.Secret = sealed
	}
	return nil
}

// checkDir: o diretório de dados pode não existir ainda (write o cria), mas não pode ser outra coisa.
func (s *Store) checkDir() error {
	fi, err := os.Stat(s.dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("diretório de dados %s: %w", s.dir, err)
	}
	if !fi.IsDir() {
		return fmt.Errorf("o diretório de dados %s é um arquivo, não um diretório; aponte dataDir (ou ADVISOR_AGENT_DATA_DIR) para um diretório", s.dir)
	}
	return nil
}

// read lê o arquivo atual (Put e Remove também leem, para preservar as outras entradas).
func (s *Store) read() (fileFormat, error) {
	f := fileFormat{Version: fileVersion}
	if err := s.checkDir(); err != nil {
		return f, err
	}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return f, nil
	}
	if err != nil {
		return f, fmt.Errorf("ler o arquivo de credenciais %s: %w", s.path, err)
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return f, fmt.Errorf("arquivo de credenciais %s corrompido: %w", s.path, err)
	}
	if f.Version != fileVersion {
		return f, fmt.Errorf("arquivo de credenciais %s em versão desconhecida (%d)", s.path, f.Version)
	}
	return f, nil
}

// write grava num arquivo temporário protegido e troca pelo definitivo (nunca fica meio escrito).
func (s *Store) write(f fileFormat) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return fmt.Errorf("criar %s: %w", s.dir, err)
	}
	b, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".databases-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := protect(name, s.dir); err != nil {
		tmp.Close()
		return fmt.Errorf("proteger o arquivo de credenciais: %w", err)
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, s.path)
}
