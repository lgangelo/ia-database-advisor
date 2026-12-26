//go:build windows

package consent

import "os"

// giveToOwner: no Windows o arquivo herda a ACL do diretório de dados (instalador, E09-20), que
// deixa o serviço ler e apagar.
func giveToOwner(*os.File, string) error { return nil }
