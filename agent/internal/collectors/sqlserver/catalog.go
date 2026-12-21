package sqlserver

import (
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// O catálogo de métricas (E10-01) é comum aos coletores: ver internal/collectors/collect.

func sample(name string, value float64, labels map[string]string) payload.TelemetrySample {
	return collect.Sample(name, value, labels)
}

func labelValue(s string) string { return collect.LabelValue(s) }

// ValidateSample confere uma amostra contra o catálogo, como a ingestão da plataforma faz.
func ValidateSample(s payload.TelemetrySample) []string { return collect.ValidateSample(s) }
