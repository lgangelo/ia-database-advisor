package sqlserver

import (
	"strings"
	"testing"
	"unicode/utf16"
)

func TestTruncateUTF16(t *testing.T) {
	if got := truncateUTF16("abc", 5); got != "abc" {
		t.Errorf("curto: %q", got)
	}
	long := strings.Repeat("é", 600)
	if got := truncateUTF16(long, maxErrorMessage); len(utf16.Encode([]rune(got))) != maxErrorMessage {
		t.Errorf("longo: %d unidades", len(utf16.Encode([]rune(got))))
	}
	// Emoji ocupa duas unidades: não pode ser partido ao meio.
	if got := truncateUTF16("a\U0001F600", 2); got != "a" {
		t.Errorf("emoji: %q", got)
	}
}
