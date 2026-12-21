package sqlserver

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Row é uma linha de resultado: nome da coluna em minúsculas → valor como o driver devolve
// (int64, float64, string, []byte para decimal, time.Time, bool ou nil). Os resultados gravados
// dos testes (JSON) chegam como float64, string e nil, e passam pelas mesmas conversões.
type Row map[string]any

// num converte um valor numérico. nil → (0, false).
func num(v any) (float64, bool) {
	switch x := v.(type) {
	case nil:
		return 0, false
	case int64:
		return float64(x), true
	case int32:
		return float64(x), true
	case int:
		return float64(x), true
	case int16:
		return float64(x), true
	case uint8:
		return float64(x), true
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	case []byte:
		f, err := strconv.ParseFloat(strings.TrimSpace(string(x)), 64)
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil
	}
	return 0, false
}

func str(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []byte:
		return string(x)
	}
	return fmt.Sprint(v)
}

func flag(v any) bool {
	f, ok := num(v)
	return ok && f != 0
}

// tm converte datetime/datetime2 (time.Time do driver ou texto RFC 3339 dos testes).
func tm(v any) (time.Time, bool) {
	switch x := v.(type) {
	case time.Time:
		return x, true
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02 15:04:05.999999999"} {
			if t, err := time.Parse(layout, x); err == nil {
				return t, true
			}
		}
	}
	return time.Time{}, false
}

// need lê uma coluna numérica obrigatória.
func need(r Row, col string) (float64, error) {
	f, ok := num(r[col])
	if !ok {
		return 0, fmt.Errorf("coluna %s ausente ou não numérica", col)
	}
	return f, nil
}
