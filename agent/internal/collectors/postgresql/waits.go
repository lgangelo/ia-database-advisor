package postgresql

import (
	"time"

	"advisor/agent/internal/payload"
)

// O PostgreSQL não guarda tempo acumulado de espera: só o estado atual de cada sessão
// (pg_stat_activity.wait_event_type). O agente amostra esse estado a cada coleta e acumula
// sessões esperando × tempo desde a amostra anterior, por classe, em db_wait_duration_ms (counter,
// zera quando o agente reinicia). Assim o aumento do contador ÷ o intervalo dá quantas sessões
// esperavam ao mesmo tempo, em média, como no SQL Server (DB-006). É uma estimativa por
// amostragem: esperas mais curtas que o intervalo podem não aparecer.

// WaitClasses são as classes enviadas, sempre todas (zero explícito). Os nomes seguem as
// categorias usadas no SQL Server quando o significado é o mesmo.
var WaitClasses = []string{"lock", "latch", "buffer_latch", "buffer_io", "network_io", "other"}

// pgWaitClass converte o wait_event_type. ok = false para esperas ociosas, que não contam.
func pgWaitClass(waitEventType string) (class string, ok bool) {
	switch waitEventType {
	case "Lock":
		return "lock", true // locks pesados (tabelas, linhas, transações)
	case "LWLock":
		return "latch", true // locks leves de estruturas internas
	case "BufferPin":
		return "buffer_latch", true // espera pelo acesso exclusivo a uma página no buffer
	case "IO":
		return "buffer_io", true // leitura e escrita em disco (dados e WAL)
	case "Client":
		return "network_io", true // sessão ativa esperando o cliente (ex.: COPY FROM STDIN)
	case "Activity", "Timeout":
		return "", false // processo ocioso ou pg_sleep/atraso de vacuum
	}
	return "other", true // IPC, Extension e tipos novos
}

// maxWaitGap: depois de um buraco maior que este (coletas falhando, máquina suspensa), a amostra
// atual não é multiplicada pelo buraco inteiro; só passa a ser a nova referência.
const maxWaitGap = 10 * time.Minute

// waitState acumula o contador entre coletas.
type waitState struct {
	at     time.Time
	totals map[string]float64
}

// waits normaliza waits.sql: soma sessões × tempo desde a amostra anterior por classe.
func (c *Collector) waits(rows []Row) ([]payload.TelemetrySample, error) {
	cur := map[string]float64{}
	for _, r := range rows {
		n, err := needNum(r, "sessions")
		if err != nil {
			return nil, err
		}
		if class, ok := pgWaitClass(str(r["wait_event_type"])); ok {
			cur[class] += n
		}
	}
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.waitAcc.totals == nil {
		c.waitAcc.totals = map[string]float64{}
	}
	if elapsed := now.Sub(c.waitAcc.at); !c.waitAcc.at.IsZero() && elapsed > 0 && elapsed <= maxWaitGap {
		ms := float64(elapsed.Milliseconds())
		for class, n := range cur {
			c.waitAcc.totals[class] += n * ms
		}
	}
	c.waitAcc.at = now
	out := make([]payload.TelemetrySample, 0, len(WaitClasses))
	for _, class := range WaitClasses {
		out = append(out, sample("db_wait_duration_ms", c.waitAcc.totals[class], map[string]string{"wait_class": class}))
	}
	return out, nil
}
