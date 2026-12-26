package sqlserver

import (
	"fmt"
	"strings"

	"advisor/agent/internal/payload"
)

// normVolumes: volumes.sql → tamanho e espaço livre por volume.
func normVolumes(rows []Row) ([]payload.TelemetrySample, error) {
	out := make([]payload.TelemetrySample, 0, 2*len(rows))
	seen := map[string]bool{}
	for _, r := range rows {
		total, err := need(r, "total_bytes")
		if err != nil {
			return nil, err
		}
		available, err := need(r, "available_bytes")
		if err != nil {
			return nil, err
		}
		// Dois volumes sem nome e do mesmo tamanho dariam a mesma série: fica o primeiro, que é o
		// de menor parte livre (ordem do script).
		name := volumeName(str(r["mount_point"]), total)
		if seen[name] {
			continue
		}
		seen[name] = true
		out = append(out,
			sample("db_volume_size_bytes", total, map[string]string{"mount": name}),
			sample("db_volume_available_bytes", available, map[string]string{"mount": name}))
	}
	return out, nil
}

// volumeName é o rótulo do volume. Sem ponto de montagem (Linux) ou em compartilhamento de rede, em
// que o caminho traz o nome de outra máquina, o volume é identificado só pelo tamanho.
func volumeName(mount string, total float64) string {
	mount = strings.TrimSpace(mount)
	size := fmt.Sprintf("%.0f GiB", total/(1<<30))
	switch {
	case mount == "":
		return "volume de " + size
	case strings.HasPrefix(mount, `\\`) && !strings.HasPrefix(mount, `\\?\`), strings.HasPrefix(mount, "//"), strings.HasPrefix(strings.ToUpper(mount), `\\?\UNC\`):
		return "rede de " + size
	}
	return labelValue(mount)
}
