package collect

import (
	"sort"
	"sync"
	"time"

	"advisor/agent/internal/payload"
)

// Estados de um coletor (collectorStateSchema do heartbeat).
const (
	StateStarting = "starting"
	StateOK       = "ok"
	StateError    = "error"
	StateDisabled = "disabled"
)

// Motivos do coletor de rotinas de backup (T-135).
const (
	CodeBackupNotConfigured = "BACKUP_NOT_CONFIGURED"
	CodeBackupUnreadable    = "BACKUP_STATE_UNREADABLE"
	MsgBackupNotConfigured  = "nenhuma rotina de backup cadastrada para este banco; no servidor do agente, rode: sudo /opt/advisor-agent/bin/advisor-agent backup setup"
)

// MaxErrorMessage é o limite da mensagem de erro no contrato (agentErrorSchema).
const MaxErrorMessage = 500

// Status é o estado de um coletor para o heartbeat (collectors[] de /agent/v1/heartbeat).
type Status struct {
	Collector     string
	InstanceRef   string
	State         string
	LastSuccessAt time.Time // zero = nunca
	ErrorCode     string
	ErrorMessage  string
}

// Tracker guarda o estado dos coletores de uma instância. Seguro para uso concorrente.
type Tracker struct {
	ref string
	mu  sync.Mutex
	m   map[string]*Status
}

// NewTracker cria o registro com todos os coletores em "starting".
func NewTracker(ref string, collectors []string) *Tracker {
	t := &Tracker{ref: ref, m: map[string]*Status{}}
	for _, c := range collectors {
		t.m[c] = &Status{Collector: c, InstanceRef: ref, State: StateStarting}
	}
	return t
}

// OK marca sucesso.
func (t *Tracker) OK(collector string, at time.Time) {
	t.Set(collector, StateOK, "", "", at)
}

// Set muda o estado. at só conta para StateOK (último sucesso).
func (t *Tracker) Set(collector, state, code, msg string, at time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	s, ok := t.m[collector]
	if !ok {
		s = &Status{Collector: collector, InstanceRef: t.ref}
		t.m[collector] = s
	}
	s.State = state
	if state == StateOK {
		s.LastSuccessAt = at
		s.ErrorCode, s.ErrorMessage = "", ""
		return
	}
	s.ErrorCode, s.ErrorMessage = code, msg
}

// All devolve o estado de todos os coletores, em ordem de nome.
func (t *Tracker) All() []Status {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]Status, 0, len(t.m))
	for _, s := range t.m {
		out = append(out, *s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Collector < out[j].Collector })
	return out
}

// ToHeartbeat converte para o formato do heartbeat (contrato v1).
func ToHeartbeat(st []Status) []payload.CollectorStatus {
	out := make([]payload.CollectorStatus, 0, len(st))
	for _, s := range st {
		cs := payload.CollectorStatus{ID: s.Collector, State: s.State}
		if s.InstanceRef != "" { // vazio = coletor do servidor: vai null
			ref := s.InstanceRef
			cs.InstanceRef = &ref
		}
		if !s.LastSuccessAt.IsZero() {
			t := s.LastSuccessAt.UTC()
			cs.LastSuccessAt = &t
		}
		if s.ErrorCode != "" {
			cs.LastError = &payload.AgentError{Code: s.ErrorCode, Message: TruncateUTF16(s.ErrorMessage, MaxErrorMessage)}
		}
		out = append(out, cs)
	}
	return out
}
