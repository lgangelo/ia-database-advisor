package sqlserver

// CodePermissionNotGranted: o dado exige uma permissão que os scripts de GRANT do agente não dão
// (de propósito, até decisão do responsável). Não é falha a corrigir pelo cliente com o GRANT atual.
const CodePermissionNotGranted = "PERMISSION_NOT_GRANTED"

// PermissionGap é uma área de coleta sem dado no SQL Server por falta de permissão (T-102).
type PermissionGap struct {
	Collector string // id no estado dos coletores (heartbeat), sempre "disabled"
	Rule      string // regra da Diagnósticos afetada
	Message   string
}

// PermissionGaps: no SQL Server, sys.stats, sys.indexes e OBJECT_NAME só mostram objetos em que o
// login tem alguma permissão; os GRANTs atuais (VIEW SERVER STATE/PERFORMANCE STATE) não dão
// visibilidade de metadados. Até a decisão do responsável (T-102) estas áreas ficam sem dado e o
// estado do coletor mostra cobertura parcial, nunca "ok".
var PermissionGaps = []PermissionGap{
	{
		Collector: "sqlserver.table_stats",
		Rule:      "DB-009",
		Message: "cobertura parcial: estatísticas desatualizadas (DB-009) sem dado no SQL Server; exige visibilidade de " +
			"metadados (sys.stats), que o GRANT do agente não dá — decisão pendente do responsável (T-102)",
	},
	{
		Collector: "sqlserver.index_usage",
		Rule:      "DB-008",
		Message: "cobertura parcial: uso dos índices existentes (DB-008) sem dado no SQL Server; exige visibilidade de " +
			"metadados (sys.indexes), que o GRANT do agente não dá — decisão pendente do responsável (T-102). " +
			"Os índices ausentes continuam em sqlserver.missing_indexes",
	},
}

func (c *Collector) markPermissionGaps() {
	for _, g := range PermissionGaps {
		c.setState(g.Collector, StateDisabled, CodePermissionNotGranted, g.Message)
	}
}
