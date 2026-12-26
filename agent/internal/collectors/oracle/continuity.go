package oracle

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
)

// Continuidade (T-171): backup do RMAN, banco de reserva (standby) e rotinas agendadas. São coletores
// opcionais: sem a permissão nova, numa PDB ou num papel em que a leitura não faz sentido, ficam
// DESLIGADOS com o motivo (cobertura parcial), nunca em falha, e o resto da coleta segue.
const (
	CollectorRMAN     = "oracle.rman"
	CollectorStandby  = "oracle.standby"
	CollectorRoutines = "oracle.routines"

	// collectorStandbyLocal é o segundo script de oracle.standby: a leitura feita no próprio standby.
	collectorStandbyLocal = "oracle.standby_local"
)

// Motivos de coletor opcional desligado (espelhados em packages/contracts/src/oracle-codes.ts).
const (
	CodeOptionalGrantMissing = "OPTIONAL_GRANT_MISSING"
	CodeConnectedToPDB       = "CONNECTED_TO_PDB"
	CodeRoutinesOnStandby    = "ROUTINES_ON_STANDBY"
	CodeQueryTooSlow         = "QUERY_TOO_SLOW"
)

const (
	rolePrimary = "PRIMARY"
	// slowRetry: descanso de um coletor opcional que passou do tempo limite, para não repetir uma
	// consulta cara a cada 5 min.
	slowRetry = 6 * time.Hour
	// minObservedGaps: com menos intervalos que isto não há ritmo observado.
	minObservedGaps = 3
	// backupHistory é a janela lida do histórico do RMAN (rman.sql).
	backupHistory = 35 * 24 * time.Hour
	// minKeepDays: piso de CONTROL_FILE_RECORD_KEEP_TIME (0 = o registro pode ser reaproveitado logo).
	minKeepDays = 2
)

// continuity roda os três coletores opcionais.
func (c *Collector) continuity(ctx context.Context, caps Capabilities) []payload.TelemetryItem {
	var out []payload.TelemetryItem
	inPDB := caps.CDB && caps.ConName != "CDB$ROOT"
	const pdbMsg = "o agente está conectado numa PDB, que não enxerga %s; conecte no CDB$ROOT com o usuário comum (C##)"

	if inPDB {
		c.disable(CollectorRMAN, CodeConnectedToPDB, fmt.Sprintf(pdbMsg, "o backup do banco inteiro"))
	} else if it := c.optional(ctx, CollectorRMAN, CollectorRMAN, caps, func(r []Row) ([]payload.TelemetrySample, error) { return normRMAN(r, caps.Role) }); it != nil {
		out = append(out, *it)
	}

	standbyScript, standbyNorm := CollectorStandby, normStandby
	if caps.Role != "" && caps.Role != rolePrimary {
		standbyScript, standbyNorm = collectorStandbyLocal, normStandbyLocal
	}
	if inPDB {
		c.disable(CollectorStandby, CodeConnectedToPDB, fmt.Sprintf(pdbMsg, "o banco de reserva"))
	} else if it := c.optional(ctx, CollectorStandby, standbyScript, caps, standbyNorm); it != nil {
		out = append(out, *it)
	}

	if caps.Role != "" && caps.Role != rolePrimary {
		c.disable(CollectorRoutines, CodeRoutinesOnStandby, "este é o banco de reserva: as rotinas rodam no banco principal")
	} else if it := c.optional(ctx, CollectorRoutines, CollectorRoutines, caps, func(r []Row) ([]payload.TelemetrySample, error) { return normRoutines(r, caps.Databases) }); it != nil {
		out = append(out, *it)
	}
	return out
}

func (c *Collector) disable(id, code, msg string) {
	c.status.Set(id, StateDisabled, code, msg, time.Time{})
}

// optional roda um script de coletor opcional. nil = desligado.
func (c *Collector) optional(ctx context.Context, id, script string, caps Capabilities, norm normalizer) *payload.TelemetryItem {
	if miss := caps.missingFor(script); len(miss) > 0 {
		c.disable(id, CodeOptionalGrantMissing, grantsMessage("falta liberar esta leitura; rode como SYSDBA", caps, miss))
		return nil
	}
	at := c.now()
	c.mu.Lock()
	resting := at.Before(c.retryAt[id])
	c.mu.Unlock()
	if resting { // continua desligado, com o motivo já gravado
		return nil
	}
	rows, err := run(ctx, c.q, c.scripts, script)
	var samples []payload.TelemetrySample
	if err == nil {
		samples, err = norm(rows)
	}
	if err != nil {
		if code, _ := Classify(err); code == CodeTimeout && ctx.Err() == nil {
			c.mu.Lock()
			c.retryAt[id] = at.Add(slowRetry)
			c.mu.Unlock()
			c.disable(id, CodeQueryTooSlow, "a consulta passou do tempo limite; o agente tenta de novo em 6 horas. "+
				"Estatísticas das tabelas internas desatualizadas são a causa mais comum: peça ao DBA para rodar DBMS_STATS.GATHER_FIXED_OBJECTS_STATS")
			c.log.Warn("coletor Oracle opcional lento", "instance_ref", c.ref, "collector", id)
			return nil
		}
		c.fail(id, err)
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.status.OK(id, c.now().UTC())
	it := c.item(id, at, append(samples, sample("db_collector_up", 1, nil))...)
	return &it
}

// ms converte uma coluna em segundos para milissegundos, sem negativo (relógio ajustado). ok = false
// quando a coluna veio nula.
func ms(r Row, col string) (float64, bool) {
	v, ok := num(r[col])
	return max(v, 0) * 1000, ok
}

// backupKinds: tipos de backup do catálogo (rótulo kind). A linha "data" do script junta os dois primeiros.
var backupKinds = map[string]bool{"full": true, "incremental": true, "log": true}

// normRMAN: rman.sql → db_backup_* do banco inteiro (as mesmas métricas da DB-013) e o detalhe por tipo.
func normRMAN(rows []Row, role string) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	for _, r := range rows {
		name := labelValue(str(r["database"]))
		db := func() map[string]string { return map[string]string{"database": name} }
		kind := str(r["kind"])
		age, found := ms(r, "age_s")
		gaps, err := need(r, "gap_count")
		if err != nil {
			return nil, err
		}
		interval, rhythm := ms(r, "interval_s")
		rhythm = rhythm && gaps >= minObservedGaps

		if backupKinds[kind] && found {
			l := func() map[string]string { return map[string]string{"database": name, "kind": kind} }
			out = append(out, sample("db_backup_kind_age_ms", age, l()))
			if d, ok := ms(r, "duration_s"); ok {
				out = append(out, sample("db_backup_kind_duration_ms", d, l()))
			}
			if rhythm {
				out = append(out, sample("db_backup_kind_interval_ms", interval, l()))
			}
		}
		if kind != "data" && kind != "log" {
			continue
		}
		if !found {
			// Sem backup no histórico deste banco. Com banco de reserva, a cópia pode ser feita lá, e o
			// registro dela não aparece aqui: nada é afirmado (a tela mostra "não verificado").
			dests, err := need(r, "standby_dests")
			if err != nil {
				return nil, err
			}
			if dests > 0 || (role != "" && role != rolePrimary) {
				continue
			}
			if age, err = unrecordedAge(r); err != nil {
				return nil, err
			}
		}
		if kind == "log" {
			if mode := strings.ToUpper(str(r["log_mode"])); mode != "NOARCHIVELOG" { // sem ARCHIVELOG não há backup de log
				out = append(out, sample("db_backup_log_age_ms", age, db()))
			}
			continue
		}
		recorded := 0.0
		if found {
			recorded = 1
		}
		out = append(out, sample("db_backup_recorded", recorded, db()), sample("db_backup_age_ms", age, db()))
		if rhythm {
			out = append(out, sample("db_backup_interval_ms", interval, db()))
		}
		if v, ok := num(r["last_run_ok"]); ok {
			out = append(out, sample("db_backup_last_run_ok", v, db()))
		}
		failed, err := need(r, "failed_24h")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_backup_failures", failed, db()))
	}
	return out, nil
}

// unrecordedAge: sem nenhum backup no histórico, há quanto tempo o banco certamente está sem um: a janela
// que o control file guarda, ou a idade do banco se ele é mais novo que ela.
func unrecordedAge(r Row) (float64, error) {
	dbAge, err := need(r, "db_age_s")
	if err != nil {
		return 0, err
	}
	keep, ok := num(r["keep_days"])
	if !ok {
		keep = minKeepDays
	}
	window := min(backupHistory.Seconds(), max(keep, minKeepDays)*86400)
	return max(min(window, dbAge), 0) * 1000, nil
}

// normStandby: standby.sql → bancos de reserva alimentados por este banco. Sem linha, db_standby_count = 0:
// nenhum conhecido, o que nunca é problema.
func normStandby(rows []Row) ([]payload.TelemetrySample, error) {
	var out []payload.TelemetrySample
	seen := map[string]bool{}
	for _, r := range rows {
		name := labelValue(str(r["standby"]))
		if seen[name] { // dois destinos para o mesmo banco: fica o menos defasado (o script ordena)
			continue
		}
		seen[name] = true
		up, err := need(r, "dest_ok")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_standby_destination_ok", up, map[string]string{"standby": name}))
		for _, m := range []struct{ col, metric string }{
			{"lag_s", "db_standby_lag_ms"}, {"sync_age_s", "db_standby_sync_age_ms"}, {"interval_s", "db_standby_interval_ms"},
			{"delay_s", "db_standby_planned_delay_ms"},
		} {
			if v, ok := ms(r, m.col); ok {
				out = append(out, sample(m.metric, v, map[string]string{"standby": name}))
			}
		}
	}
	return append(out, sample("db_standby_count", float64(len(seen)), nil)), nil
}

// normStandbyLocal: standby_local.sql → a defasagem do próprio banco, quando ele é o standby.
func normStandbyLocal(rows []Row) ([]payload.TelemetrySample, error) {
	if len(rows) != 1 {
		return nil, fmt.Errorf("%s: esperada 1 linha, vieram %d", collectorStandbyLocal, len(rows))
	}
	r := rows[0]
	out := []payload.TelemetrySample{sample("db_standby_count", 1, nil)}
	lag, ok := applyLag(str(r["apply_lag"]), str(r["computed_at"]), str(r["datum_at"]))
	if !ok {
		var v float64
		if v, ok = ms(r, "checkpoint_age_s"); ok {
			lag = time.Duration(v) * time.Millisecond
		}
	}
	if ok {
		out = append(out, sample("db_standby_lag_ms", float64(lag.Milliseconds()), map[string]string{"standby": labelValue(str(r["standby"]))}))
	}
	return out, nil
}

var applyLagRe = regexp.MustCompile(`^\+?(\d{1,6}) (\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$`)

// dataguardTime é o formato de TIME_COMPUTED e DATUM_TIME em V$DATAGUARD_STATS.
const dataguardTime = "01/02/2006 15:04:05"

// applyLag lê "+DD HH:MM:SS" e soma o tempo desde o último dado recebido do principal: com a conexão
// parada, o valor da view congela.
func applyLag(value, computed, datum string) (time.Duration, bool) {
	m := applyLagRe.FindStringSubmatch(strings.TrimSpace(value))
	if m == nil {
		return 0, false
	}
	var n [4]int
	for i := range n {
		n[i], _ = strconv.Atoi(m[i+1]) // só dígitos, pela expressão acima
	}
	lag := time.Duration(n[0]*24+n[1])*time.Hour + time.Duration(n[2])*time.Minute + time.Duration(n[3])*time.Second
	at, err1 := time.Parse(dataguardTime, strings.TrimSpace(computed))
	last, err2 := time.Parse(dataguardTime, strings.TrimSpace(datum))
	if err1 == nil && err2 == nil && at.After(last) {
		lag += at.Sub(last)
	}
	return lag, true
}

// normRoutines: routines.sql → rotinas por contêiner (formato comum, T-172). Contêiner sem rotina sai com
// db_routine_count = 0: consultado, e não há nenhuma.
func normRoutines(rows []Row, databases []string) ([]payload.TelemetrySample, error) {
	total := map[string]float64{}
	var out []payload.TelemetrySample
	for _, r := range rows {
		database := str(r["database"])
		n, err := need(r, "routine_count")
		if err != nil {
			return nil, err
		}
		total[database] = n
		name := str(r["routine"])
		if i, ok := num(r["same_name"]); ok && i > 1 { // mesmo nome em outro dono, que não é enviado
			name = fmt.Sprintf("%s (%d)", collect.TruncateUTF16(name, collect.MaxLabelValueLength-8), int(i))
		}
		l := func() map[string]string {
			return map[string]string{"database": labelValue(database), "routine": labelValue(name)}
		}
		state, err := need(r, "state_code")
		if err != nil {
			return nil, err
		}
		failures, err := need(r, "failures_24h")
		if err != nil {
			return nil, err
		}
		out = append(out, sample("db_routine_state", state, l()), sample("db_routine_failures", failures, l()))
		if v, ok := num(r["last_ok"]); ok {
			out = append(out, sample("db_routine_last_run_ok", v, l()))
		}
		for _, m := range []struct{ col, metric string }{
			{"last_age_s", "db_routine_last_run_age_ms"}, {"duration_s", "db_routine_duration_ms"},
			{"next_in_s", "db_routine_next_run_ms"}, {"delay_s", "db_routine_delay_ms"},
			{"interval_s", "db_routine_interval_ms"},
		} {
			if v, ok := ms(r, m.col); ok {
				out = append(out, sample(m.metric, v, l()))
			}
		}
	}
	out = append(fillDatabases("db_routine_count", databases, total), out...)
	if p := collect.ValidateCardinality(out); len(p) > 0 {
		return nil, fmt.Errorf("acima do teto de séries por banco: %s", strings.Join(p, "; "))
	}
	return out, nil
}
