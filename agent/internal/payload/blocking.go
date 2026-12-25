package payload

import "time"

// MaxBlockingSessions é o limite de sessões por foto (MAX_BLOCKING_SESSIONS do contrato).
const MaxBlockingSessions = 10

// BlockingSnapshot espelha blockingSnapshotSchema (packages/contracts/src/agent/blocking.ts):
// quem causa o bloqueio num banco (T-123). Nunca leva texto de consulta, máquina ou IP.
type BlockingSnapshot struct {
	InstanceRef string            `json:"instanceRef"`
	CollectedAt time.Time         `json:"collectedAt"`
	Sessions    []BlockingSession `json:"sessions"`
}

// BlockingSession é uma origem do bloqueio: segura outras e não espera por ninguém. nil = a
// engine não informa (o contrato exige o campo, com null).
type BlockingSession struct {
	SessionID         *string `json:"sessionId"` // nil: transação sem sessão (preparada ou órfã)
	User              *string `json:"user"`
	Program           *string `json:"program"`
	TransactionOpenMs *int64  `json:"transactionOpenMs"`
	IdleInTransaction *bool   `json:"idleInTransaction"`
	BlockedCount      int     `json:"blockedCount"`
}

// BlockingSessionsConfig liga o envio de quem causa o bloqueio (config remota).
type BlockingSessionsConfig struct {
	Enabled bool `json:"enabled"`
}
