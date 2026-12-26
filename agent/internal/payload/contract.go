package payload

import "time"

// Mensagens do contrato Agente ↔ API v1 (packages/contracts/src/agent, E09-01), além do lote de
// telemetria (telemetry.go). Escritas à mão enquanto não há geração de structs Go a partir do
// JSON Schema (DECISIONS T-45); TestContractFixtures decodifica cada fixture válida sem aceitar
// campo desconhecido e confere que a serialização volta idêntica.

// SchemaVersion é a versão de todas as mensagens do contrato.
const SchemaVersion = 1

// EnrollRequest é o corpo de POST /agent/v1/enroll (sem assinatura).
type EnrollRequest struct {
	SchemaVersion   int         `json:"schemaVersion"`
	EnrollmentToken string      `json:"enrollmentToken"`
	Agent           EnrollAgent `json:"agent"`
}

// EnrollAgent descreve a máquina onde o agente roda.
type EnrollAgent struct {
	Hostname  string `json:"hostname"`
	OS        string `json:"os"`
	OSVersion string `json:"osVersion,omitempty"`
	Arch      string `json:"arch"`
	Version   string `json:"version"`
}

// EnrollResponse traz a credencial individual (mostrada uma única vez).
type EnrollResponse struct {
	SchemaVersion            int              `json:"schemaVersion"`
	AgentID                  string           `json:"agentId"`
	Credential               EnrollCredential `json:"credential"`
	HeartbeatIntervalSeconds int              `json:"heartbeatIntervalSeconds"`
}

// EnrollCredential: por ora só "secret" (mTLS acrescenta "certificate", E09-15).
type EnrollCredential struct {
	Type   string `json:"type"`
	Secret string `json:"secret"`
}

// HeartbeatRequest é o corpo de POST /agent/v1/heartbeat.
type HeartbeatRequest struct {
	SchemaVersion int               `json:"schemaVersion"`
	AgentVersion  string            `json:"agentVersion"`
	Hostname      string            `json:"hostname"`
	UptimeSeconds int64             `json:"uptimeSeconds"`
	ConfigVersion *string           `json:"configVersion"`
	Buffer        HeartbeatBuffer   `json:"buffer"`
	Collectors    []CollectorStatus `json:"collectors"`
	// QueryTextConsents: bancos com o texto das consultas ligado aqui (T-176). Ponteiro: lista vazia
	// diz "nenhum"; nil (campo ausente) não afirma nada.
	QueryTextConsents *[]QueryTextConsent `json:"queryTextConsents,omitempty"`
}

// QueryTextConsent é a autorização de um banco, criada neste servidor (D-25).
type QueryTextConsent struct {
	InstanceRef string    `json:"instanceRef"`
	ConsentID   string    `json:"consentId"`
	EnabledAt   time.Time `json:"enabledAt"`
}

// HeartbeatBuffer resume o buffer local.
type HeartbeatBuffer struct {
	Bytes          int64      `json:"bytes"`
	OldestAt       *time.Time `json:"oldestAt"`
	DroppedBatches int64      `json:"droppedBatches"`
}

// CollectorStatus é o estado de um coletor.
type CollectorStatus struct {
	ID            string      `json:"id"`
	InstanceRef   *string     `json:"instanceRef"`
	State         string      `json:"state"`
	LastSuccessAt *time.Time  `json:"lastSuccessAt"`
	LastError     *AgentError `json:"lastError"`
}

// AgentError é um erro reportado pelo agente.
type AgentError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// HeartbeatResponse é a resposta do heartbeat.
type HeartbeatResponse struct {
	SchemaVersion            int       `json:"schemaVersion"`
	ServerTime               time.Time `json:"serverTime"`
	ConfigVersion            string    `json:"configVersion"`
	HeartbeatIntervalSeconds int       `json:"heartbeatIntervalSeconds"`
}

// AgentConfig é a resposta de GET /agent/v1/config.
type AgentConfig struct {
	SchemaVersion            int              `json:"schemaVersion"`
	ConfigVersion            string           `json:"configVersion"`
	AgentID                  string           `json:"agentId"`
	HeartbeatIntervalSeconds int              `json:"heartbeatIntervalSeconds"`
	Collection               CollectionLimits `json:"collection"`
	Telemetry                TelemetryLimits  `json:"telemetry"`
	// BlockingSessions: enviar quem causa o bloqueio (T-123). nil = desligado.
	BlockingSessions *BlockingSessionsConfig `json:"blockingSessions,omitempty"`
	// HostMetrics: coleta de métricas do servidor (T-121). nil = desligada.
	HostMetrics *HostMetricsConfig `json:"hostMetrics,omitempty"`
	Instances   []InstanceConfig   `json:"instances"`
}

// HostMetricsConfig liga a coleta de métricas do servidor (E09-25).
type HostMetricsConfig struct {
	Enabled         bool `json:"enabled"`
	IntervalSeconds int  `json:"intervalSeconds"`
}

// CollectionLimits são os intervalos de coleta permitidos.
type CollectionLimits struct {
	MinIntervalSeconds int `json:"minIntervalSeconds"`
	MaxIntervalSeconds int `json:"maxIntervalSeconds"`
}

// TelemetryLimits são os limites do lote de telemetria.
type TelemetryLimits struct {
	MaxBodyBytes       int `json:"maxBodyBytes"`
	MaxItemsPerBatch   int `json:"maxItemsPerBatch"`
	MaxSamplesPerBatch int `json:"maxSamplesPerBatch"`
}

// InstanceConfig é um banco que este agente deve coletar.
type InstanceConfig struct {
	InstanceRef               string `json:"instanceRef"`
	Name                      string `json:"name"`
	Engine                    string `json:"engine"`
	CollectionIntervalSeconds int    `json:"collectionIntervalSeconds"`
	// QueryText: o que a plataforma respondeu à autorização local (T-176). Nunca liga sozinho.
	QueryText *QueryTextConfig `json:"queryText,omitempty"`
}

// QueryTextConfig: id reconhecido (pode enviar) ou revogado (apagar a autorização local).
type QueryTextConfig struct {
	AcceptedConsentID *string `json:"acceptedConsentId"`
	RevokedConsentID  *string `json:"revokedConsentId"`
}

// TelemetryAccepted é a resposta 202 de POST /agent/v1/telemetry.
type TelemetryAccepted struct {
	SchemaVersion  int    `json:"schemaVersion"`
	BatchID        string `json:"batchId"`
	Duplicate      bool   `json:"duplicate"`
	Samples        int    `json:"samples"`
	DroppedSamples int    `json:"droppedSamples"`
}
