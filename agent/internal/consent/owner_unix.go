//go:build !windows

package consent

import (
	"os"
	"syscall"
)

// giveToOwner: 0600 e, quando o comando roda como root, o mesmo dono do diretório de dados (o
// serviço tem usuário próprio e precisa ler o arquivo). Pelo arquivo aberto, nunca pelo caminho.
func giveToOwner(f *os.File, dir string) error {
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
