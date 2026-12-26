//go:build !windows

package credentials

import (
	"errors"
	"os"
	"syscall"
)

// seal no Linux: AES-256-GCM com a chave local credentials.key (DECISIONS T-93). Não há cofre do
// sistema garantido em servidor Linux sem interface; a chave em arquivo separado, com o mesmo dono
// e 0600, tira a senha do databases.json. Não protege contra o root nem contra o próprio usuário
// do serviço, que leem os dois arquivos.
func seal(dir, ref, plain string) (sealedSecret, error) {
	return keyFileSeal(dir, ref, plain)
}

func unseal(dir, ref string, s sealedSecret) (string, error) {
	switch s.Scheme {
	case schemeKeyFile:
		return keyFileUnseal(dir, ref, s)
	case schemeLegacyPlain:
		return s.Data, nil
	}
	return "", errors.New("senha cifrada em outro sistema operacional; rode \"advisor-agent db add\" de novo")
}

// protect: 0600 e, se rodando como root, o mesmo dono do diretório de dados (o serviço do
// agente roda com usuário próprio). Usa o arquivo já aberto, nunca o caminho: o diretório é do
// usuário do agente, que poderia trocar o temporário por um link e levar o chown do root (sudo
// "db add") para outro arquivo do servidor.
func protect(f *os.File, dir string) error {
	if err := f.Chmod(0o600); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return nil
	}
	fi, err := os.Stat(dir)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	return f.Chown(int(st.Uid), int(st.Gid))
}
