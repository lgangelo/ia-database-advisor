package dbsetup

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"advisor/agent/internal/logging"
)

// SocketDirs são os diretórios onde os pacotes do PostgreSQL criam o socket (Debian/Ubuntu e
// RHEL usam /var/run/postgresql, que costuma ser link para /run/postgresql; compilação própria
// e algumas imagens usam /tmp).
var SocketDirs = []string{"/var/run/postgresql", "/run/postgresql", "/tmp"}

// Server é um PostgreSQL local achado pelo socket.
type Server struct {
	Port      int
	SocketDir string
	OwnerUID  int // dono do socket = usuário de sistema que roda o servidor
	OwnerGID  int
	// AdminUser e AdminPassword só são usados quando o servidor pede senha até no socket. Vazios, vale a
	// autenticação peer. A senha existe só durante o db setup.
	AdminUser     string
	AdminPassword logging.Secret
}

func (s Server) String() string {
	return fmt.Sprintf("porta %d (socket em %s, usuário de sistema uid %d)", s.Port, s.SocketDir, s.OwnerUID)
}

// Discover procura sockets .s.PGSQL.<porta> nos diretórios. O mesmo diretório por dois caminhos
// (link) conta uma vez, e a mesma porta em dois diretórios (ex.: /run/postgresql e /tmp) conta
// como um servidor, ficando o primeiro diretório da lista.
func Discover(dirs []string) []Server {
	var out []Server
	seenDir := map[string]bool{}
	seenPort := map[int]bool{}
	for _, d := range dirs {
		real, err := filepath.EvalSymlinks(d)
		if err != nil || seenDir[real] {
			continue
		}
		seenDir[real] = true
		matches, _ := filepath.Glob(filepath.Join(d, ".s.PGSQL.*"))
		sort.Strings(matches)
		for _, m := range matches {
			suffix := strings.TrimPrefix(filepath.Base(m), ".s.PGSQL.")
			port, err := strconv.Atoi(suffix)
			if err != nil || port <= 0 || port > 65535 || seenPort[port] {
				continue // .s.PGSQL.5432.lock e afins
			}
			fi, err := os.Stat(m)
			if err != nil || fi.Mode()&os.ModeSocket == 0 {
				continue
			}
			uid, gid, ok := owner(fi)
			if !ok {
				continue
			}
			seenPort[port] = true
			out = append(out, Server{Port: port, SocketDir: d, OwnerUID: uid, OwnerGID: gid})
		}
	}
	return out
}
