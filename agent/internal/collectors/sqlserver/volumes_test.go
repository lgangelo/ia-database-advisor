package sqlserver

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"advisor/agent/internal/collectors/collect"
)

func TestVolumeName(t *testing.T) {
	const gib = 1 << 30
	cases := map[string]string{
		`D:\`:                        `D:\`,
		`C:\dados\`:                  `C:\dados\`,
		"":                           "volume de 100 GiB",
		`\\servidor\banco\`:          "rede de 100 GiB",
		`//servidor/banco`:           "rede de 100 GiB",
		`\\?\UNC\servidor\banco\`:    "rede de 100 GiB",
		`\\?\Volume{0a1b2c3d-0000}\`: `\\?\Volume{0a1b2c3d-0000}\`,
	}
	for in, want := range cases {
		if got := volumeName(in, 100*gib); got != want {
			t.Errorf("%q = %q, esperado %q", in, got, want)
		}
	}
}

func TestNormVolumes(t *testing.T) {
	s, err := normVolumes([]Row{
		{"mount_point": nil, "total_bytes": int64(200 << 30), "available_bytes": int64(1 << 30)},
		{"mount_point": nil, "total_bytes": int64(200 << 30), "available_bytes": int64(50 << 30)},
		{"mount_point": `D:\`, "total_bytes": int64(300 << 30), "available_bytes": int64(90 << 30)},
	})
	if err != nil || len(s) != 4 || s[1].Labels["mount"] != "volume de 200 GiB" || s[1].Value != 1<<30 {
		t.Errorf("%v %v", s, err)
	}
	if _, err := normVolumes([]Row{{"mount_point": `D:\`, "total_bytes": int64(1), "available_bytes": nil}}); err == nil {
		t.Error("espaço livre ausente deveria ser erro, não zero")
	}
	b, err := os.ReadFile("../../../scripts/sqlserver/volumes.sql")
	if err != nil || !strings.Contains(string(b), fmt.Sprintf("TOP (%d)", collect.ObjectSeriesPerDatabase)) {
		t.Errorf("volumes.sql: teto diferente de ObjectSeriesPerDatabase (%v)", err)
	}
}
