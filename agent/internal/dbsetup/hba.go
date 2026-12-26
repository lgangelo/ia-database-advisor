package dbsetup

import (
	"errors"
	"strings"
)

// HBARule é a linha do pg_hba.conf que libera só o papel do agente, só no banco postgres e só
// vindo deste servidor, com senha SCRAM.
func HBARule(role string) string {
	return "host  postgres  " + role + "  127.0.0.1/32  scram-sha-256"
}

// AddHBARule põe a regra antes da primeira regra de rede: no pg_hba.conf vale a primeira que
// combina. O resto do arquivo fica igual, byte a byte.
func AddHBARule(content, rule string) (string, error) {
	if strings.Contains(strings.ToLower(content), "patroni") {
		return "", errors.New("o arquivo é gerado pelo Patroni, que apagaria a mudança; inclua a linha na configuração dele")
	}
	added := "# AI Database Advisor: login do agente, só deste servidor\n" + rule + "\n"
	pos := 0
	continued := false // a linha anterior terminou em \ e segue nesta
	for _, line := range strings.SplitAfter(content, "\n") {
		if !continued && isNetworkRule(line) {
			return content[:pos] + added + content[pos:], nil
		}
		pos += len(line)
		if line != "" {
			continued = strings.HasSuffix(strings.TrimRight(line, "\r\n"), "\\")
		}
	}
	if continued {
		return "", errors.New("a última linha do arquivo termina em \\")
	}
	if content != "" && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	return content + added, nil
}

// isNetworkRule: host, hostssl, hostnossl, hostgssenc, hostnogssenc e os include do PostgreSQL 16.
func isNetworkRule(line string) bool {
	f := strings.Fields(line)
	return len(f) > 0 && (strings.HasPrefix(f[0], "host") || strings.HasPrefix(f[0], "include"))
}
