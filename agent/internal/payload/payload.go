// Package payload isola o formato dos lotes do resto do agente.
//
// O formato definitivo vem dos schemas do agente (E09-01, packages/contracts → structs Go
// gerados). Até lá, buffer e transporte só conhecem a interface Envelope: quando os tipos
// gerados chegarem, eles implementam Envelope e nada no buffer nem no transporte muda.
package payload

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"advisor/agent/internal/buffer"
)

// Kind identifica o tipo de lote. O transporte usa o Kind para escolher a rota.
type Kind string

// Envelope é qualquer lote que o agente envia à plataforma.
type Envelope interface {
	// Kind diz o tipo do lote (ex.: telemetry, heartbeat).
	Kind() Kind
	// BatchID é a chave de idempotência (UUIDv7, T-07). A plataforma trata repetição como 409.
	BatchID() string
	// ContentType do corpo, ex.: application/json.
	ContentType() string
	// Encode serializa o corpo (sem compressão).
	Encode() ([]byte, error)
}

// MaxCompressedBytes: limite do corpo comprimido de um lote (API_CONTRACTS §2.3, 1 MiB).
const MaxCompressedBytes = 1 << 20

// ErrTooLarge: o lote comprimido passa do limite aceito pela plataforma.
var ErrTooLarge = errors.New("lote comprimido maior que 1 MiB")

// ToItem serializa e comprime (gzip) um envelope para o buffer.
func ToItem(e Envelope) (buffer.Item, error) {
	if e.BatchID() == "" || e.Kind() == "" {
		return buffer.Item{}, errors.New("envelope sem batchId ou kind")
	}
	raw, err := e.Encode()
	if err != nil {
		return buffer.Item{}, fmt.Errorf("serializar lote %s: %w", e.Kind(), err)
	}
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	if _, err := zw.Write(raw); err != nil {
		return buffer.Item{}, err
	}
	if err := zw.Close(); err != nil {
		return buffer.Item{}, err
	}
	if b.Len() > MaxCompressedBytes {
		return buffer.Item{}, ErrTooLarge
	}
	return buffer.Item{
		ID:              e.BatchID(),
		Kind:            string(e.Kind()),
		ContentType:     e.ContentType(),
		ContentEncoding: "gzip",
		Body:            b.Bytes(),
	}, nil
}

// NewID gera um UUIDv7 (RFC 9562): 48 bits de milissegundos + aleatório. Biblioteca padrão.
func NewID(now time.Time) (string, error) {
	var u [16]byte
	if _, err := rand.Read(u[6:]); err != nil {
		return "", err
	}
	ms := uint64(now.UnixMilli())
	var ts [8]byte
	binary.BigEndian.PutUint64(ts[:], ms)
	copy(u[0:6], ts[2:8])
	u[6] = (u[6] & 0x0f) | 0x70 // versão 7
	u[8] = (u[8] & 0x3f) | 0x80 // variante RFC 9562
	h := hex.EncodeToString(u[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32], nil
}
