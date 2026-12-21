package payload

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"errors"
	"io"
	"regexp"
	"testing"
	"time"
)

type fakeEnvelope struct {
	id   string
	body []byte
}

func (f fakeEnvelope) Kind() Kind              { return "telemetry" }
func (f fakeEnvelope) BatchID() string         { return f.id }
func (f fakeEnvelope) ContentType() string     { return "application/json" }
func (f fakeEnvelope) Encode() ([]byte, error) { return f.body, nil }

func TestToItemCompresses(t *testing.T) {
	body := bytes.Repeat([]byte(`{"name":"db_active_sessions","value":12},`), 200)
	it, err := ToItem(fakeEnvelope{id: "0193f6c3-0000-7000-8000-000000000000", body: body})
	if err != nil {
		t.Fatal(err)
	}
	if it.ContentEncoding != "gzip" || it.Kind != "telemetry" || it.ContentType != "application/json" {
		t.Fatalf("%+v", it)
	}
	if len(it.Body) >= len(body) {
		t.Fatal("corpo não foi comprimido")
	}
	zr, err := gzip.NewReader(bytes.NewReader(it.Body))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(zr)
	if !bytes.Equal(got, body) {
		t.Fatal("conteúdo alterado na compressão")
	}
}

func TestToItemRejectsOversizedAndInvalid(t *testing.T) {
	big := make([]byte, 2*MaxCompressedBytes)
	_, _ = rand.Read(big) // aleatório não comprime
	if _, err := ToItem(fakeEnvelope{id: "x", body: big}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("esperava ErrTooLarge: %v", err)
	}
	if _, err := ToItem(fakeEnvelope{id: "", body: []byte("{}")}); err == nil {
		t.Fatal("envelope sem id deveria falhar")
	}
}

var uuidV7 = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func TestNewIDIsSortableUUIDv7(t *testing.T) {
	t0 := time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC)
	a, err := NewID(t0)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := NewID(t0.Add(time.Millisecond))
	if !uuidV7.MatchString(a) || !uuidV7.MatchString(b) {
		t.Fatalf("formato inválido: %s %s", a, b)
	}
	if !(a < b) {
		t.Fatalf("UUIDv7 deve ser ordenável pelo tempo: %s >= %s", a, b)
	}
}
