//go:build windows

package dbsetup

import (
	"sort"
	"strconv"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const sqlRegistryRoot = `SOFTWARE\Microsoft\Microsoft SQL Server`

// LocalSQLServers lê no registro as instâncias instaladas, a porta de cada uma e se o TCP/IP está
// ligado. O que não der para ler fica de fora: o db setup segue com o endereço digitado.
func LocalSQLServers() []SQLServer {
	names, err := registry.OpenKey(registry.LOCAL_MACHINE, sqlRegistryRoot+`\Instance Names\SQL`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer names.Close()
	list, err := names.ReadValueNames(0)
	if err != nil {
		return nil
	}
	sort.Strings(list)
	var out []SQLServer
	for _, name := range list {
		id, _, err := names.GetStringValue(name)
		if err != nil {
			continue
		}
		s := SQLServer{Instance: name}
		if strings.EqualFold(name, SQLDefaultInstance) {
			s.Instance = ""
		}
		tcp := sqlRegistryRoot + `\` + id + `\MSSQLServer\SuperSocketNetLib\Tcp`
		if k, err := registry.OpenKey(registry.LOCAL_MACHINE, tcp, registry.QUERY_VALUE); err == nil {
			v, _, err := k.GetIntegerValue("Enabled")
			s.TCP = err == nil && v == 1
			k.Close()
		}
		if k, err := registry.OpenKey(registry.LOCAL_MACHINE, tcp+`\IPAll`, registry.QUERY_VALUE); err == nil {
			for _, value := range []string{"TcpPort", "TcpDynamicPorts"} {
				text, _, err := k.GetStringValue(value)
				if err != nil {
					continue
				}
				first, _, _ := strings.Cut(text, ",")
				if port, err := strconv.Atoi(strings.TrimSpace(first)); err == nil && port > 0 && port <= 65535 {
					s.Port = port
					break
				}
			}
			k.Close()
		}
		out = append(out, s)
	}
	return out
}
