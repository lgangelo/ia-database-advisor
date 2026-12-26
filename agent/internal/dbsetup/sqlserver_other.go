//go:build !windows

package dbsetup

// LocalSQLServers só acha instâncias no Windows. No Linux há uma por máquina, na porta 1433.
func LocalSQLServers() []SQLServer { return nil }
