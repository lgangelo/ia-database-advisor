package dbsetup

import "crypto/rand"

// policyAlphabet tem 64 símbolos, para cada byte sorteado virar um caractere sem viés. Nada que o
// SQL, o shell ou uma URL interprete.
const policyAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"

// NewPolicyPassword gera a senha dos logins do SQL Server e do Oracle: 30 caracteres (o máximo do
// Oracle até a 21c), cerca de 178 bits. Sempre com pelo menos duas maiúsculas, duas minúsculas, dois
// números e dois símbolos, para passar na política de senha do Windows e nas funções de verificação
// do Oracle.
func NewPolicyPassword() (string, error) {
	for {
		b := make([]byte, 30)
		if _, err := rand.Read(b); err != nil {
			return "", err
		}
		for i := range b {
			b[i] = policyAlphabet[b[i]&63]
		}
		if meetsPolicy(string(b)) {
			return string(b), nil
		}
	}
}

func meetsPolicy(s string) bool {
	var upper, lower, digit, symbol int
	for _, c := range s {
		switch {
		case c >= 'A' && c <= 'Z':
			upper++
		case c >= 'a' && c <= 'z':
			lower++
		case c >= '0' && c <= '9':
			digit++
		default:
			symbol++
		}
	}
	return min(upper, lower, digit, symbol) >= 2
}
