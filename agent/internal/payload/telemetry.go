package payload

import (
	"encoding/json"
	"errors"
	"time"
)

// KindTelemetry é o lote de POST /agent/v1/telemetry.
const KindTelemetry Kind = "telemetry"

// TelemetrySchemaVersion acompanha AGENT_SCHEMA_VERSION de packages/contracts/src/agent.
const TelemetrySchemaVersion = 1

// TelemetryBatch espelha telemetryBatchSchema (packages/contracts/src/agent/telemetry.ts,
// JSON Schema em packages/contracts/schemas/agent/telemetry-batch.schema.json). Escrito à mão
// enquanto a geração de structs Go a partir do JSON Schema não existe; o teste
// TestTelemetryMatchesContractFixtures decodifica as fixtures válidas do contrato sem aceitar
// campo desconhecido e confere que a serialização volta idêntica.
type TelemetryBatch struct {
	SchemaVersion int             `json:"schemaVersion"`
	ID            string          `json:"batchId"`
	SentAt        time.Time       `json:"sentAt"`
	AgentVersion  string          `json:"agentVersion"`
	Items         []TelemetryItem `json:"items"`
	// Blocking: quem causa os bloqueios (T-123); só com a opção ligada na config remota.
	Blocking []BlockingSnapshot `json:"blocking,omitempty"`
}

// TelemetryItem é o resultado de um coletor numa instância.
type TelemetryItem struct {
	InstanceRef string            `json:"instanceRef"`
	Collector   string            `json:"collector"`
	CollectedAt time.Time         `json:"collectedAt"`
	Metrics     []TelemetrySample `json:"metrics"`
}

// TelemetrySample é uma amostra. Labels nunca é nil (o contrato exige objeto, mesmo vazio).
type TelemetrySample struct {
	Name   string            `json:"name"`
	Type   string            `json:"type"`
	Value  float64           `json:"value"`
	Unit   string            `json:"unit"`
	Labels map[string]string `json:"labels"`
}

// NewTelemetryBatch fecha um lote: gera o batchId (UUIDv7) e marca sentAt em UTC, sem fração
// de segundo. O lote pode esperar no buffer; reenvios usam o mesmo batchId (idempotência).
func NewTelemetryBatch(now time.Time, agentVersion string, items []TelemetryItem) (*TelemetryBatch, error) {
	if len(items) == 0 {
		return nil, errors.New("lote de telemetria sem itens")
	}
	id, err := NewID(now)
	if err != nil {
		return nil, err
	}
	for i := range items {
		items[i].CollectedAt = items[i].CollectedAt.UTC()
		for j := range items[i].Metrics {
			if items[i].Metrics[j].Labels == nil {
				items[i].Metrics[j].Labels = map[string]string{}
			}
		}
	}
	return &TelemetryBatch{
		SchemaVersion: TelemetrySchemaVersion,
		ID:            id,
		SentAt:        now.UTC().Truncate(time.Second),
		AgentVersion:  agentVersion,
		Items:         items,
	}, nil
}

// Kind implementa Envelope.
func (b *TelemetryBatch) Kind() Kind { return KindTelemetry }

// BatchID implementa Envelope.
func (b *TelemetryBatch) BatchID() string { return b.ID }

// ContentType implementa Envelope.
func (b *TelemetryBatch) ContentType() string { return "application/json" }

// Encode implementa Envelope.
func (b *TelemetryBatch) Encode() ([]byte, error) { return json.Marshal(b) }
