// Package identity guarda a credencial individual do agente (recebida no enrollment, E09-02) e
// assina as chamadas à plataforma com ADV1-HMAC-SHA256 (DECISIONS T-31,
// packages/contracts/src/agent/signature.ts).
//
// A credencial fica em <dataDir>/identity.json, com permissão 0600 (no Windows, o instalador
// restringe a ACL do diretório de dados à conta do serviço e a administradores).
package identity

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"advisor/agent/internal/fsperm"
	"advisor/agent/internal/logging"
)

// FileName é o arquivo da credencial dentro do diretório de dados.
const FileName = "identity.json"

// Constantes do contrato (signature.ts).
const (
	Algorithm       = "ADV1-HMAC-SHA256"
	AuthScheme      = "Agent"
	TimestampHeader = "X-Agent-Timestamp"
	NonceHeader     = "X-Agent-Nonce"
)

var (
	// ErrNotEnrolled: o agente ainda não tem credencial.
	ErrNotEnrolled = errors.New("agente sem credencial: rode \"advisor-agent enroll\" com o token gerado no app")

	uuidRe   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	secretRe = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

// Identity é a credencial do agente.
type Identity struct {
	AgentID    string         `json:"agentId"`
	Secret     logging.Secret `json:"secret"`
	EnrolledAt time.Time      `json:"enrolledAt"`
}

// Validate confere o formato do contrato (UUID e 32 bytes em base64url).
func (id Identity) Validate() error {
	if !uuidRe.MatchString(id.AgentID) {
		return errors.New("credencial inválida: agentId fora do formato UUID")
	}
	if !secretRe.MatchString(id.Secret.Reveal()) {
		return errors.New("credencial inválida: segredo fora do formato (43 caracteres base64url)")
	}
	return nil
}

// fileFormat é como a credencial é gravada (o tipo Secret se recusa a serializar o valor).
type fileFormat struct {
	AgentID    string    `json:"agentId"`
	Secret     string    `json:"secret"`
	EnrolledAt time.Time `json:"enrolledAt"`
}

// Path devolve o caminho do arquivo de credencial.
func Path(dataDir string) string { return filepath.Join(dataDir, FileName) }

// Load lê a credencial. Sem arquivo → ErrNotEnrolled.
func Load(dataDir string) (Identity, error) {
	b, err := os.ReadFile(Path(dataDir))
	if errors.Is(err, os.ErrNotExist) {
		return Identity{}, ErrNotEnrolled
	}
	if err != nil {
		return Identity{}, fmt.Errorf("ler credencial: %w", err)
	}
	var f fileFormat
	if err := json.Unmarshal(b, &f); err != nil {
		return Identity{}, errors.New("credencial ilegível; refaça o enrollment com um token novo")
	}
	id := Identity{AgentID: f.AgentID, Secret: logging.NewSecret(f.Secret), EnrolledAt: f.EnrolledAt}
	return id, id.Validate()
}

// Save grava a credencial de forma atômica (arquivo temporário + rename) com permissão 0600.
func Save(dataDir string, id Identity) error {
	if err := id.Validate(); err != nil {
		return err
	}
	// 0700 mesmo se o diretório já existia com permissão mais aberta.
	if err := fsperm.PrivateDir(dataDir); err != nil {
		return err
	}
	b, err := json.MarshalIndent(fileFormat{AgentID: id.AgentID, Secret: id.Secret.Reveal(), EnrolledAt: id.EnrolledAt.UTC()}, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dataDir, ".identity-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil && !isWindows() {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), Path(dataDir))
}

func isWindows() bool { return filepath.Separator == '\\' }

// Canonical monta o texto canônico da assinatura (signature.ts → agentCanonicalString).
func Canonical(method, target, timestamp, nonce, bodySHA256Hex string) string {
	return strings.Join([]string{
		Algorithm, strings.ToUpper(method), target, timestamp, nonce, strings.ToLower(bodySHA256Hex),
	}, "\n")
}

// Signature calcula base64url_sem_padding(HMAC-SHA256(base64url_decode(secret), canônico)).
func Signature(secret, canonical string) (string, error) {
	key, err := base64.RawURLEncoding.DecodeString(secret)
	if err != nil {
		return "", errors.New("segredo do agente não é base64url válido")
	}
	m := hmac.New(sha256.New, key)
	m.Write([]byte(canonical))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil)), nil
}

// BodySHA256Hex é o hash dos bytes do corpo como trafegam (vazio = hash de "").
func BodySHA256Hex(body []byte) string {
	h := sha256.Sum256(body)
	return hex.EncodeToString(h[:])
}

// Signer assina requests com a credencial. Implementa transport.Signer.
type Signer struct {
	ID    Identity
	Now   func() time.Time       // nil = relógio real
	Nonce func() (string, error) // nil = 16 bytes aleatórios em base64url
}

// Sign acrescenta Authorization, X-Agent-Timestamp e X-Agent-Nonce. O alvo assinado é o
// caminho + query exatamente como vão na linha de requisição (URL.RequestURI).
func (s Signer) Sign(req *http.Request, body []byte) error {
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	nonceFn := randomNonce
	if s.Nonce != nil {
		nonceFn = s.Nonce
	}
	nonce, err := nonceFn()
	if err != nil {
		return err
	}
	ts := strconv.FormatInt(now().Unix(), 10)
	canon := Canonical(req.Method, req.URL.RequestURI(), ts, nonce, BodySHA256Hex(body))
	sig, err := Signature(s.ID.Secret.Reveal(), canon)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", AuthScheme+" "+s.ID.AgentID+"."+sig)
	req.Header.Set(TimestampHeader, ts)
	req.Header.Set(NonceHeader, nonce)
	return nil
}

func randomNonce() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b[:]), nil
}
