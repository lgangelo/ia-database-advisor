package platform

import (
	"testing"

	"advisor/agent/internal/payload"
)

func TestBlockingSessionsSetting(t *testing.T) {
	s := &Session{}
	if s.BlockingSessions() {
		t.Error("sem config remota: desligado")
	}
	for name, c := range map[string]struct {
		cfg  *payload.BlockingSessionsConfig
		want bool
	}{
		"plataforma antiga": {nil, false},
		"desligado":         {&payload.BlockingSessionsConfig{}, false},
		"ligado":            {&payload.BlockingSessionsConfig{Enabled: true}, true},
	} {
		s.config = &payload.AgentConfig{BlockingSessions: c.cfg}
		if got := s.BlockingSessions(); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}
