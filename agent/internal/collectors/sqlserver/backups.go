package sqlserver

import (
	"context"
	"fmt"

	"advisor/agent/internal/payload"
)

// CollectorBackups lê o histórico de cópias de segurança do msdb (DB-013).
const CollectorBackups = "sqlserver.backups"

// CodeBackupHistoryDenied: o login não lê msdb.dbo.backupset. Instalações anteriores ao coletor não
// têm essa permissão; por isso é cobertura parcial (coletor desligado), nunca coletor em falha.
const CodeBackupHistoryDenied = "BACKUP_HISTORY_DENIED"

const msgBackupHistoryDenied = "o login do agente não lê o histórico de backup (msdb.dbo.backupset); " +
	"rode de novo o script de permissões desta versão (advisor-agent db grants), que agora libera só essa leitura"

// backups roda o coletor de backup. nil = desligado (versão ou permissão).
func (c *Collector) backups(ctx context.Context, caps Capabilities) *payload.TelemetryItem {
	sc := c.scripts[CollectorBackups]
	if !sc.Supports(caps.Version.Major, caps.Version.Minor) {
		c.setState(CollectorBackups, StateDisabled, CodeUnsupported, fmt.Sprintf("exige versão %d.%d ou mais nova", sc.MinMajor, sc.MinMinor))
		return nil
	}
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, CollectorBackups, "")
	var samples []payload.TelemetrySample
	if err == nil {
		samples, err = normBackups(rows)
	}
	if err != nil {
		if code, _ := Classify(err); code == CodePermissionDenied {
			c.setState(CollectorBackups, StateDisabled, CodeBackupHistoryDenied, msgBackupHistoryDenied)
			return nil
		}
		c.fail(CollectorBackups, err)
		it := c.item(CollectorBackups, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.ok(CollectorBackups)
	it := c.item(CollectorBackups, at, append(samples, sample("db_collector_up", 1, nil))...)
	return &it
}

// normBackups: backups.sql → tempo sem cópia (dados e log) por banco.
func normBackups(rows []Row) ([]payload.TelemetrySample, error) {
	out := make([]payload.TelemetrySample, 0, 3*len(rows))
	for _, r := range rows {
		age, err := need(r, "data_age_s")
		if err != nil {
			return nil, err
		}
		recorded := 0.0
		if flag(r["has_data"]) {
			recorded = 1
		}
		l := dbLabel(r)
		// Relógio ajustado ou fim do horário de verão: idade negativa vira zero.
		out = append(out,
			sample("db_backup_recorded", recorded, l),
			sample("db_backup_age_ms", max(age, 0)*1000, copyLabels(l)))
		if v, ok := num(r["log_age_s"]); ok { // NULL: modelo SIMPLE, não há backup de log
			out = append(out, sample("db_backup_log_age_ms", max(v, 0)*1000, copyLabels(l)))
		}
	}
	return out, nil
}
