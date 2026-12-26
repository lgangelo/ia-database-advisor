package payload

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"advisor/agent/internal/buffer"
)

// KindQueryText é o lote só com texto das consultas (D-25, T-178): mesma rota da telemetria, mas à
// parte, para uma recusa não derrubar métricas e para a autorização ser conferida de novo no envio.
const KindQueryText Kind = "telemetry.query_text"

// MaxQueryTexts é o limite do contrato por banco e lote (AGENT_LIMITS.maxQueryTextsPerInstance).
const MaxQueryTexts = 50

// QueryTextSet são os textos de um banco, com a autorização que vale para eles.
type QueryTextSet struct {
	InstanceRef string      `json:"instanceRef"`
	ConsentID   string      `json:"consentId"`
	Texts       []QueryText `json:"texts"`
}

// QueryText é um comando sem valores. Text nil: o agente não garantiu a limpeza, vai só o id.
type QueryText struct {
	Database string  `json:"database"`
	QueryID  string  `json:"queryId"`
	Text     *string `json:"text"`
}

// NewQueryTextBatch fecha um lote só com texto das consultas.
func NewQueryTextBatch(now time.Time, agentVersion string, set QueryTextSet) (*TelemetryBatch, error) {
	if len(set.Texts) == 0 || len(set.Texts) > MaxQueryTexts {
		return nil, errors.New("lote de texto das consultas vazio ou grande demais")
	}
	b, err := newBatch(now, agentVersion)
	if err != nil {
		return nil, err
	}
	b.Items, b.QueryTexts = []TelemetryItem{}, []QueryTextSet{set}
	return b, nil
}

// QueryTextSets lê de volta os textos de um lote do buffer.
func QueryTextSets(it buffer.Item) ([]QueryTextSet, error) {
	zr, err := gzip.NewReader(bytes.NewReader(it.Body))
	if err != nil {
		return nil, fmt.Errorf("abrir lote do buffer: %w", err)
	}
	raw, err := io.ReadAll(io.LimitReader(zr, 8<<20))
	if err != nil {
		return nil, fmt.Errorf("ler lote do buffer: %w", err)
	}
	var b TelemetryBatch
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, errors.New("lote do buffer ilegível")
	}
	return b.QueryTexts, nil
}
