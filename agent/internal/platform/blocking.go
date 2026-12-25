package platform

// BlockingSessions diz se a config remota pede quem causa o bloqueio (T-123). Sem config, sem o
// campo (plataforma antiga) ou com enabled false: o agente não consulta nem envia.
func (s *Session) BlockingSessions() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.config != nil && s.config.BlockingSessions != nil && s.config.BlockingSessions.Enabled
}
