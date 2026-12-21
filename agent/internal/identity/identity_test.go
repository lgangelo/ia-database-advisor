package identity

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"advisor/agent/internal/logging"
)

// Vetores do contrato (E09-01), relativos a agent/internal/identity.
const vectorsPath = "../../../packages/contracts/fixtures/agent/hmac/v1-vectors.json"

type vectorFile struct {
	AgentID string `json:"agentId"`
	Secret  string `json:"secret"`
	Vectors []struct {
		Name          string `json:"name"`
		Method        string `json:"method"`
		Target        string `json:"target"`
		Timestamp     string `json:"timestamp"`
		Nonce         string `json:"nonce"`
		BodyBase64    string `json:"bodyBase64"`
		BodySHA256Hex string `json:"bodySha256Hex"`
		Canonical     string `json:"canonical"`
		Signature     string `json:"signature"`
		Authorization string `json:"authorization"`
	} `json:"vectors"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	b, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("vetores HMAC do contrato: %v", err)
	}
	var v vectorFile
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Vectors) == 0 {
		t.Fatal("arquivo de vetores vazio")
	}
	return v
}

func TestSignatureMatchesContractVectors(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.Vectors {
		t.Run(c.Name, func(t *testing.T) {
			body, err := base64.StdEncoding.DecodeString(c.BodyBase64)
			if err != nil {
				t.Fatal(err)
			}
			if got := BodySHA256Hex(body); got != c.BodySHA256Hex {
				t.Fatalf("hash do corpo: %s, esperado %s", got, c.BodySHA256Hex)
			}
			canon := Canonical(c.Method, c.Target, c.Timestamp, c.Nonce, c.BodySHA256Hex)
			if canon != c.Canonical {
				t.Fatalf("canônico:\n%q\nesperado\n%q", canon, c.Canonical)
			}
			sig, err := Signature(v.Secret, canon)
			if err != nil || sig != c.Signature {
				t.Fatalf("assinatura %s (%v), esperado %s", sig, err, c.Signature)
			}

			// O Signer produz o mesmo cabeçalho a partir de um request real.
			req, err := http.NewRequest(strings.ToUpper(c.Method), "https://plataforma.exemplo"+c.Target, bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			sec, err := strconv.ParseInt(c.Timestamp, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			ts := time.Unix(sec, 0)
			s := Signer{
				ID:    Identity{AgentID: v.AgentID, Secret: logging.NewSecret(v.Secret)},
				Now:   func() time.Time { return ts },
				Nonce: func() (string, error) { return c.Nonce, nil },
			}
			if err := s.Sign(req, body); err != nil {
				t.Fatal(err)
			}
			if req.Header.Get("Authorization") != c.Authorization ||
				req.Header.Get(TimestampHeader) != c.Timestamp || req.Header.Get(NonceHeader) != c.Nonce {
				t.Fatalf("cabeçalhos: %v", req.Header)
			}
		})
	}
}

func TestRandomNonceFormat(t *testing.T) {
	n, err := randomNonce()
	if err != nil {
		t.Fatal(err)
	}
	if len(n) < 16 || len(n) > 64 || strings.ContainsAny(n, "+/=") {
		t.Fatalf("nonce fora do contrato: %q", n)
	}
	m, _ := randomNonce()
	if n == m {
		t.Fatal("nonce repetido")
	}
}

func TestSaveLoadAndPermissions(t *testing.T) {
	dir := t.TempDir()
	if _, err := Load(dir); !errors.Is(err, ErrNotEnrolled) {
		t.Fatalf("sem arquivo: %v", err)
	}
	v := loadVectors(t)
	id := Identity{AgentID: v.AgentID, Secret: logging.NewSecret(v.Secret), EnrolledAt: time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)}
	if err := Save(dir, id); err != nil {
		t.Fatal(err)
	}
	got, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got.AgentID != id.AgentID || got.Secret.Reveal() != v.Secret || !got.EnrolledAt.Equal(id.EnrolledAt) {
		t.Fatalf("%+v", got)
	}
	if runtime.GOOS != "windows" {
		fi, _ := os.Stat(Path(dir))
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("permissão %o", fi.Mode().Perm())
		}
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("arquivo temporário sobrou: %v", entries)
	}
	if err := Save(dir, Identity{AgentID: "x", Secret: logging.NewSecret("y")}); err == nil {
		t.Fatal("credencial inválida não pode ser gravada")
	}
	_ = os.WriteFile(Path(dir), []byte("{lixo"), 0o600)
	if _, err := Load(dir); err == nil || strings.Contains(err.Error(), v.Secret) {
		t.Fatalf("arquivo corrompido: %v", err)
	}
}

func TestSaveFechaDiretorioJaExistente(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no Windows a permissão é a ACL do instalador")
	}
	dir := filepath.Join(t.TempDir(), "dados")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	v := loadVectors(t)
	if err := Save(dir, Identity{AgentID: v.AgentID, Secret: logging.NewSecret(v.Secret), EnrolledAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o700 {
		t.Fatalf("diretório já existente ficou com %o, esperado 700", fi.Mode().Perm())
	}
}
