package payload

import (
	"encoding/json"
	"errors"
	"time"
)

// KindTelemetry é o lote de POST /agent/v1/telemetry.
const KindTelemetry Kind = "telemetry"

// KindHostTelemetry é o lote só com métricas do servidor (T-121): mesma rota, mas opcional para a
// plataforma, que pode ter o recurso desligado (ver transport.Forwarder.Optional).
const KindHostTelemetry Kind = "telemetry.host"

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
	// Host são as métricas do servidor (T-121); só com a opção ligada na config remota.
	Host []TelemetryHostItem `json:"host,omitempty"`
	// QueryTexts: texto das consultas sem valores (D-25); só com a autorização deste servidor.
	QueryTexts []QueryTextSet `json:"queryTexts,omitempty"`
}

// TelemetryHostItem é o resultado de um coletor do servidor (prefixo "host."), sem instância.
type TelemetryHostItem struct {
	Collector   string            `json:"collector"`
	CollectedAt time.Time         `json:"collectedAt"`
	Metrics     []TelemetrySample `json:"metrics"`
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
	b, err := newBatch(now, agentVersion)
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
	b.Items = items
	return b, nil
}

// NewHostBatch fecha um lote só com métricas do servidor. Vai separado dos lotes de banco: se a
// plataforma recusar um, o outro não se perde.
func NewHostBatch(now time.Time, agentVersion string, host []TelemetryHostItem) (*TelemetryBatch, error) {
	if len(host) == 0 {
		return nil, errors.New("lote do servidor sem itens")
	}
	b, err := newBatch(now, agentVersion)
	if err != nil {
		return nil, err
	}
	b.Items, b.Host = []TelemetryItem{}, host // o contrato exige a lista items, mesmo vazia
	return b, nil
}

func newBatch(now time.Time, agentVersion string) (*TelemetryBatch, error) {
	id, err := NewID(now)
	if err != nil {
		return nil, err
	}
	return &TelemetryBatch{
		SchemaVersion: TelemetrySchemaVersion,
		ID:            id,
		SentAt:        now.UTC().Truncate(time.Second),
		AgentVersion:  agentVersion,
	}, nil
}

// Kind implementa Envelope.
func (b *TelemetryBatch) Kind() Kind {
	if len(b.QueryTexts) > 0 {
		return KindQueryText
	}
	if len(b.Items) == 0 && len(b.Host) > 0 {
		return KindHostTelemetry
	}
	return KindTelemetry
}

// BatchID implementa Envelope.
func (b *TelemetryBatch) BatchID() string { return b.ID }

// ContentType implementa Envelope.
func (b *TelemetryBatch) ContentType() string { return "application/json" }

// Encode implementa Envelope.
func (b *TelemetryBatch) Encode() ([]byte, error) { return json.Marshal(b) }
