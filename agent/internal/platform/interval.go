package platform

import "time"

// Limites absolutos do intervalo de coleta (AGENT_LIMITS.min/maxCollectionIntervalSeconds). Valem
// mesmo que a config remota peça outra coisa.
const (
	MinCollectionInterval = 15 * time.Second
	MaxCollectionInterval = time.Hour
)

// CollectionInterval é o intervalo de coleta de uma instância (E09-05): o que a config remota manda
// para ela, limitado pelo mínimo e pelo máximo da própria config e pelos limites do contrato. Sem
// config remota, ou sem a instância nela, vale o do cadastro local (db add -interval), com os
// mesmos limites. Lido a cada agendamento: a mudança vale a partir da próxima coleta.
func (s *Session) CollectionInterval(instanceRef string, local time.Duration) time.Duration {
	s.mu.Lock()
	cfg := s.config
	s.mu.Unlock()
	d, source := local, "local"
	if cfg != nil {
		for _, in := range cfg.Instances {
			if in.InstanceRef == instanceRef && in.CollectionIntervalSeconds > 0 {
				d, source = time.Duration(in.CollectionIntervalSeconds)*time.Second, "remota"
				break
			}
		}
		lo := time.Duration(cfg.Collection.MinIntervalSeconds) * time.Second
		hi := time.Duration(cfg.Collection.MaxIntervalSeconds) * time.Second
		if lo > 0 && hi >= lo {
			d = min(max(d, lo), hi)
		}
	}
	d = min(max(d, MinCollectionInterval), MaxCollectionInterval)
	s.noteInterval(instanceRef, d, source)
	return d
}

// noteInterval registra no log quando o intervalo efetivo de uma instância muda.
func (s *Session) noteInterval(instanceRef string, d time.Duration, source string) {
	s.mu.Lock()
	if s.intervals == nil {
		s.intervals = map[string]time.Duration{}
	}
	prev, seen := s.intervals[instanceRef]
	s.intervals[instanceRef] = d
	s.mu.Unlock()
	if seen && prev != d && s.Log != nil {
		s.Log.Info("intervalo de coleta alterado", "instance_ref", instanceRef, "from", prev.String(), "to", d.String(), "source", source)
	}
}

// Limites do intervalo de heartbeat (AGENT_LIMITS.min/maxHeartbeatIntervalSeconds). Um valor fora
// da faixa vindo da plataforma (bug de config ou proxy adulterado) é ignorado, com aviso no log:
// 1 s faria todos os agentes martelarem o heartbeat, e um valor enorme deixaria o agente
// "offline" no app.
const (
	MinHeartbeatInterval = 15 * time.Second
	MaxHeartbeatInterval = time.Hour
)

// ValidHeartbeatInterval diz se d está dentro dos limites do contrato.
func ValidHeartbeatInterval(d time.Duration) bool {
	return d >= MinHeartbeatInterval && d <= MaxHeartbeatInterval
}
