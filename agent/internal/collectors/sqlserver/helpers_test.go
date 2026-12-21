package sqlserver_test

import (
	"testing"

	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/payload"
)

// assertCatalog falha se alguma amostra não passaria na validação da ingestão (catálogo E10-01)
// ou se o item não atende ao contrato do lote (coletor sqlserver.*, ao menos uma métrica).
func assertCatalog(t *testing.T, items []payload.TelemetryItem) {
	t.Helper()
	for _, it := range items {
		if len(it.Metrics) == 0 {
			t.Errorf("%s: item sem métricas (o contrato exige ao menos uma)", it.Collector)
		}
		for _, m := range it.Metrics {
			for _, p := range sqlserver.ValidateSample(m) {
				t.Errorf("%s: %s", it.Collector, p)
			}
		}
	}
}
