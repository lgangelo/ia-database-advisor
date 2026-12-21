package collect

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Row é uma linha de resultado: nome da coluna em minúsculas → valor como o driver devolve
// (inteiros, float64, string, []byte para decimal/numeric, time.Time, bool ou nil). Os resultados
// gravados dos testes (JSON) chegam como float64, string e nil, e passam pelas mesmas conversões.
type Row map[string]any

// Num converte um valor numérico. nil → (0, false).
func Num(v any) (float64, bool) {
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
	case int8:
		return float64(x), true
	case uint8:
		return float64(x), true
	case uint32:
		return float64(x), true
	case uint64:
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
	case fmt.Stringer: // ex.: numeric do driver
		f, err := strconv.ParseFloat(strings.TrimSpace(x.String()), 64)
		return f, err == nil
	}
	return 0, false
}

// Str converte um valor em texto. nil → "".
func Str(v any) string {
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

// Flag é verdadeiro para valores numéricos diferentes de zero (e bool true).
func Flag(v any) bool {
	f, ok := Num(v)
	return ok && f != 0
}

// Tm converte data e hora (time.Time do driver ou texto RFC 3339 dos testes).
func Tm(v any) (time.Time, bool) {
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

// Need lê uma coluna numérica obrigatória.
func Need(r Row, col string) (float64, error) {
	f, ok := Num(r[col])
	if !ok {
		return 0, fmt.Errorf("coluna %s ausente ou não numérica", col)
	}
	return f, nil
}
