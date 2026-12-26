package sqlserver

import (
	"fmt"
	"time"

	"advisor/agent/internal/payload"
)

// queryTimeout limita os coletores que só leem contadores em memória ou o estado dos volumes: se um
// deles demora isto, algo está errado (disco que não responde) e não pode segurar o resto do ciclo.
// Os demais coletores continuam limitados pelo tempo da tarefa.
var queryTimeout = map[string]time.Duration{
	"sqlserver.performance":     10 * time.Second,
	"sqlserver.system":          10 * time.Second,
	"sqlserver.transaction_log": 10 * time.Second,
	"sqlserver.volumes":         10 * time.Second,
}

// normPerformance: performance.sql → movimento, acerto de cache e vida útil da página. Sem nenhuma
// linha, os contadores do SQL Server estão desativados: é falha da coleta, não zero.
func normPerformance(rows []Row) ([]payload.TelemetrySample, error) {
	if len(rows) == 0 {
		return nil, fmt.Errorf("sqlserver.performance: nenhum contador de desempenho (desativados na instância)")
	}
	out := make([]payload.TelemetrySample, 0, len(rows))
	var hits, base float64
	var hasHits bool
	for _, r := range rows {
		v, err := need(r, "value")
		if err != nil {
			return nil, err
		}
		switch name := str(r["counter"]); name {
		case "transactions":
			out = append(out, sample("db_transactions_total", v, dbLabel(r)))
		case "batch_requests":
			out = append(out, sample("db_batch_requests_total", v, nil))
		case "page_life_seconds":
			out = append(out, sample("db_page_life_expectancy_ms", v*1000, nil))
		case "cache_hits":
			hits, hasHits = v, true
		case "cache_base":
			base = v
		default:
			return nil, fmt.Errorf("sqlserver.performance: contador inesperado %q", name)
		}
	}
	// Sem leitura no período medido (base 0) não há razão a calcular.
	if hasHits && base > 0 {
		out = append(out, sample("db_cache_hit_ratio", min(hits/base, 1), nil))
	}
	return out, nil
}

// cpuTotals é a leitura acumulada de CPU do processo do SQL Server.
type cpuTotals struct {
	processMs float64 // tempo de CPU usado, somando todos os processadores
	clockMs   float64 // relógio do servidor (ms_ticks), na mesma leitura
	startedMs float64 // quando o SQL Server subiu, no mesmo relógio
	cpus      float64
}

// cpuUsage é a parte da capacidade de CPU usada pelo SQL Server entre duas leituras. Sem leitura
// anterior, com reinício (início, contador ou relógio diferente) ou sem tempo decorrido, não há valor.
func cpuUsage(prev, cur cpuTotals) (float64, bool) {
	used, elapsed := cur.processMs-prev.processMs, cur.clockMs-prev.clockMs
	if prev.processMs <= 0 || prev.startedMs != cur.startedMs || used < 0 || elapsed <= 0 || cur.cpus <= 0 {
		return 0, false
	}
	return min(used/(elapsed*cur.cpus), 1), true
}

// system normaliza system.sql e calcula o uso de CPU desde a coleta anterior.
func (c *Collector) system(rows []Row) ([]payload.TelemetrySample, error) {
	out, cur, err := normSystem(rows)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.cpuPrev
	c.cpuPrev = cur
	c.mu.Unlock()
	if v, ok := cpuUsage(prev, cur); ok {
		out = append(out, sample("db_cpu_usage_ratio", v, nil))
	}
	return out, nil
}

// normSystem: system.sql → memória do servidor e a leitura de CPU. CPU ausente ou zerada não derruba
// a memória: só fica sem o uso.
func normSystem(rows []Row) ([]payload.TelemetrySample, cpuTotals, error) {
	var cpu cpuTotals
	if len(rows) != 1 {
		return nil, cpu, fmt.Errorf("sqlserver.system: esperada 1 linha, vieram %d", len(rows))
	}
	total, err := need(rows[0], "memory_total_kb")
	if err != nil {
		return nil, cpu, err
	}
	available, err := need(rows[0], "memory_available_kb")
	if err != nil {
		return nil, cpu, err
	}
	cpu.processMs, _ = num(rows[0]["process_cpu_ms"])
	cpu.clockMs, _ = num(rows[0]["uptime_ms"])
	cpu.startedMs, _ = num(rows[0]["started_ms"])
	cpu.cpus, _ = num(rows[0]["cpu_count"])
	return []payload.TelemetrySample{
		sample("db_server_memory_total_bytes", total*1024, nil),
		sample("db_server_memory_available_bytes", available*1024, nil),
	}, cpu, nil
}

// normTransactionLog: transaction_log.sql → uso do log e motivo de não reaproveitar o espaço. Banco
// sem contador de log não ganha uso, mas o motivo continua valendo.
func normTransactionLog(rows []Row) ([]payload.TelemetrySample, error) {
	out := make([]payload.TelemetrySample, 0, 2*len(rows))
	for _, r := range rows {
		size, hasSize := num(r["log_size_kb"])
		used, hasUsed := num(r["log_used_kb"])
		if hasSize && hasUsed && size > 0 {
			out = append(out, sample("db_log_used_ratio", min(used/size, 1), dbLabel(r)))
		}
		if wait, ok := num(r["log_reuse_wait"]); ok {
			out = append(out, sample("db_log_reuse_wait", wait, dbLabel(r)))
		}
	}
	return out, nil
}
