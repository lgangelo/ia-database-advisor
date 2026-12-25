// Package dbsetup tem as peças do "advisor-agent db setup" (T-122): senha aleatória, verificador
// SCRAM e descoberta de servidores PostgreSQL locais pelos sockets.
package dbsetup

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"regexp"
)

// SCRAMIterations é o padrão do PostgreSQL (scram_iterations = 4096).
const SCRAMIterations = 4096

// NewPassword gera uma senha de 256 bits em base64url (43 caracteres, sem símbolos que o shell
// ou o psql interpretem). Ela só existe na memória do processo e no cofre local do agente.
func NewPassword() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// SCRAMVerifier calcula o verificador que o PostgreSQL guarda em pg_authid.rolpassword
// (SCRAM-SHA-256$<iterações>:<sal>$<StoredKey>:<ServerKey>, RFC 5802/7677). Mandar o verificador
// no ALTER ROLE ... PASSWORD faz o servidor gravá-lo como está: a senha nunca chega ao servidor,
// e com log_statement = ddl ou all o log guarda só o verificador. A senha precisa ser ASCII
// imprimível (a de NewPassword é), para o SASLprep não alterar nada.
func SCRAMVerifier(password string, salt []byte, iterations int) (string, error) {
	for _, c := range []byte(password) {
		if c < 0x21 || c > 0x7e {
			return "", fmt.Errorf("senha com caractere fora do ASCII imprimível")
		}
	}
	salted, err := pbkdf2.Key(sha256.New, password, salt, iterations, sha256.Size)
	if err != nil {
		return "", err
	}
	clientKey := mac(salted, "Client Key")
	stored := sha256.Sum256(clientKey)
	serverKey := mac(salted, "Server Key")
	enc := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("SCRAM-SHA-256$%d:%s$%s:%s", iterations, enc(salt), enc(stored[:]), enc(serverKey)), nil
}

// NewSCRAMVerifier usa um sal aleatório de 16 bytes (o tamanho que o PostgreSQL usa).
func NewSCRAMVerifier(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	return SCRAMVerifier(password, salt, SCRAMIterations)
}

func mac(key []byte, msg string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(msg))
	return h.Sum(nil)
}

var verifierRe = regexp.MustCompile(`SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+`)

// RedactVerifier tira verificadores SCRAM de um texto (a saída do psql, num erro, pode ecoar o
// comando).
func RedactVerifier(s string) string {
	return verifierRe.ReplaceAllString(s, "SCRAM-SHA-256$<oculto>")
}

// roleRe é o nome de papel aceito pelo db setup: sem aspas, minúsculo, até 63 bytes.
var roleRe = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)

// ValidRole diz se o nome de papel é aceito.
func ValidRole(s string) bool { return roleRe.MatchString(s) }
