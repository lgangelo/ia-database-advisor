package oracle

import (
	"context"
	"errors"
	"regexp"
	"strings"
)

// Este arquivo é só do "advisor-agent db setup": a coleta nunca escreve no banco.

var monitorUserRe = regexp.MustCompile(`^[A-Z][A-Z0-9_$#]{0,127}$`)

// ValidMonitorUser diz se o nome (em maiúsculas) serve para o usuário de monitoramento. É a regra do
// script de GRANT.
func ValidMonitorUser(s string) bool { return monitorUserRe.MatchString(s) }

// Exec roda os comandos em ordem e para no primeiro erro. O pool tem uma conexão só, então o ALTER
// SESSION de um comando vale para o seguinte.
func (d *DB) Exec(ctx context.Context, statements ...string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, s := range statements {
		if _, err := d.db.ExecContext(ctx, s); err != nil {
			return scrub(err, d.t.Password.Reveal())
		}
	}
	return nil
}

// GrantBlock tira do script de GRANT o bloco PL/SQL e troca as variáveis, para rodar sem o SQL*Plus.
func GrantBlock(script, user, password string) (string, error) {
	if !ValidMonitorUser(user) {
		return "", errors.New("nome de usuário inválido")
	}
	if password == "" || strings.ContainsAny(password, "\"'~&\r\n") {
		return "", errors.New("senha com caractere não aceito")
	}
	start := strings.Index(script, "\nDECLARE\n")
	end := strings.Index(script, "\nEND;\n/\n")
	if start < 0 || end < start {
		return "", errors.New("o script de GRANT não tem o bloco esperado")
	}
	block := script[start+1 : end+len("\nEND;")]
	block = strings.NewReplacer("&&ADVISOR_LOGIN", user, "&&ADVISOR_PASSWORD", password).Replace(block)
	if strings.Contains(block, "&") {
		return "", errors.New("o script de GRANT tem uma variável desconhecida")
	}
	return block, nil
}
