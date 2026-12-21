package credentials

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// KeyFileName é a chave local que cifra as senhas no Linux (DECISIONS T-93). Fica ao lado de
// databases.json, com a mesma proteção (0600 e dono do diretório de dados), mas em arquivo
// separado: o databases.json sozinho (cópia de backup, anexo num chamado, permissão errada) não
// revela nenhuma senha.
const KeyFileName = "credentials.key"

const (
	schemeKeyFile = "aes256gcm-keyfile"
	// schemeLegacyPlain é o formato das primeiras versões no Linux (senha em claro no arquivo 0600).
	// Ainda é lido; a próxima gravação o substitui pelo cifrado.
	schemeLegacyPlain = "file-0600"
	keySize           = 32
)

// aadPrefix amarra o texto cifrado a este uso e à instância: uma senha copiada para outra entrada
// não abre.
const aadPrefix = "advisor-agent/db-credential/v1/"

func keyPath(dir string) string { return filepath.Join(dir, KeyFileName) }

// loadKey lê a chave. create = gera uma nova se não existir (só na gravação).
func loadKey(dir string, create bool) ([]byte, error) {
	path := keyPath(dir)
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && create {
		return createKey(dir)
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("chave das credenciais %s não existe; cadastre o banco de novo com \"advisor-agent db add\"", path)
	}
	if err != nil {
		return nil, fmt.Errorf("ler a chave das credenciais %s: %w", path, err)
	}
	if len(b) != keySize {
		return nil, fmt.Errorf("chave das credenciais %s inválida (%d bytes, esperados %d)", path, len(b), keySize)
	}
	return b, nil
}

// createKey grava a chave num temporário já protegido e só então a publica com link, que falha se
// outro processo tiver criado a chave ao mesmo tempo (nesse caso vale a dele).
func createKey(dir string) ([]byte, error) {
	key := make([]byte, keySize)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, ".credentials-*.key")
	if err != nil {
		return nil, err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := protect(name, dir); err != nil {
		tmp.Close()
		return nil, fmt.Errorf("proteger a chave das credenciais: %w", err)
	}
	if _, err := tmp.Write(key); err != nil {
		tmp.Close()
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Link(name, keyPath(dir)); err != nil {
		if errors.Is(err, os.ErrExist) {
			return loadKey(dir, false)
		}
		return nil, fmt.Errorf("gravar a chave das credenciais: %w", err)
	}
	return key, nil
}

func keyFileSeal(dir, ref, plain string) (sealedSecret, error) {
	key, err := loadKey(dir, true)
	if err != nil {
		return sealedSecret{}, err
	}
	gcm, err := newGCM(key)
	if err != nil {
		return sealedSecret{}, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return sealedSecret{}, err
	}
	out := gcm.Seal(nonce, nonce, []byte(plain), []byte(aadPrefix+ref))
	return sealedSecret{Scheme: schemeKeyFile, Data: base64.StdEncoding.EncodeToString(out)}, nil
}

func keyFileUnseal(dir, ref string, s sealedSecret) (string, error) {
	key, err := loadKey(dir, false)
	if err != nil {
		return "", err
	}
	gcm, err := newGCM(key)
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(s.Data)
	if err != nil || len(raw) < gcm.NonceSize() {
		return "", errors.New("senha cifrada em formato inválido")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], []byte(aadPrefix+ref))
	if err != nil {
		return "", fmt.Errorf("a senha não abre com a chave %s (chave trocada ou arquivo alterado); cadastre o banco de novo", keyPath(dir))
	}
	return string(plain), nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
