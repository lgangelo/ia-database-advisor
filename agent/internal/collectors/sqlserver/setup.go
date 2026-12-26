package sqlserver

import (
	"context"
	"database/sql/driver"
	"errors"
	"strings"
)

// Este arquivo é só do "advisor-agent db setup": a coleta nunca escreve no banco.

// Exec roda os lotes em ordem, na mesma conexão (o USE de um vale para o seguinte), e para no
// primeiro erro.
func (d *DB) Exec(ctx context.Context, batches ...string) error {
	conn, err := d.db.Conn(ctx)
	if err != nil {
		return d.scrub(err)
	}
	defer conn.Close()
	for _, b := range batches {
		if _, err := conn.ExecContext(ctx, b); err != nil {
			// Não devolve ao pool uma conexão que pode ter ficado em outro banco.
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			return d.scrub(err)
		}
	}
	return nil
}

// GrantBatches prepara o script de GRANT para rodar sem o sqlcmd: troca as variáveis e separa nos GO.
func GrantBatches(script, login, password string) ([]string, error) {
	if login == "" || strings.ContainsAny(login, "[]'\"$\r\n") {
		return nil, errors.New("nome de login inválido")
	}
	if password == "" || strings.ContainsAny(password, "'$\r\n") {
		return nil, errors.New("senha com caractere não aceito")
	}
	text := strings.NewReplacer("$(ADVISOR_LOGIN)", login, "$(ADVISOR_PASSWORD)", password).Replace(script)
	if strings.Contains(text, "$(") {
		return nil, errors.New("o script de GRANT tem uma variável desconhecida")
	}
	var out, cur []string
	flush := func() {
		if b := strings.TrimSpace(strings.Join(cur, "\n")); b != "" {
			out = append(out, b)
		}
		cur = nil
	}
	for _, line := range strings.Split(text, "\n") {
		if strings.EqualFold(strings.TrimSpace(line), "GO") {
			flush()
			continue
		}
		cur = append(cur, line)
	}
	flush()
	return out, nil
}
