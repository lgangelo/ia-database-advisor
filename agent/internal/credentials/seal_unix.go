//go:build !windows

package credentials

import (
	"errors"
	"os"
	"syscall"
)

const schemeFile = "file-0600"

// seal no Linux: a proteção é o próprio arquivo (0600, diretório 0700, dono = usuário do agente).
// Não há cofre do sistema garantido em servidor Linux sem interface (DECISIONS T-63).
func seal(plain string) (sealedSecret, error) {
	return sealedSecret{Scheme: schemeFile, Data: plain}, nil
}

func unseal(s sealedSecret) (string, error) {
	if s.Scheme != schemeFile {
		return "", errors.New("senha cifrada em outro sistema operacional; rode \"advisor-agent db add\" de novo")
	}
	return s.Data, nil
}

// protect: 0600 e, se rodando como root, o mesmo dono do diretório de dados (o serviço do
// agente roda com usuário próprio).
func protect(path, dir string) error {
	if err := os.Chmod(path, 0o600); err != nil {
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
	return os.Chown(path, int(st.Uid), int(st.Gid))
}
