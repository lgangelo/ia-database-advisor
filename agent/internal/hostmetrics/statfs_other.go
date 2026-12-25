//go:build !linux

package hostmetrics

import "errors"

// Supported diz se a coleta existe nesta plataforma (Windows: etapa seguinte da D-22).
const Supported = false

func systemStatfs(string) (Usage, error) {
	return Usage{}, errors.New("não disponível nesta plataforma")
}
