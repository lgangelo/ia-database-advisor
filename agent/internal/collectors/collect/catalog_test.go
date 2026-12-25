package collect

import (
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"advisor/agent/internal/payload"
)

// catalogTS fica fora de agent/; o vm-test.sh e o CI levam o arquivo junto (git archive).
const catalogTS = "../../../../packages/contracts/src/metrics/catalog.ts"

// TestCatalogMatchesContracts confere o catálogo Go contra METRIC_CATALOG do TypeScript.
func TestCatalogMatchesContracts(t *testing.T) {
	b, err := os.ReadFile(catalogTS)
	if os.IsNotExist(err) {
		t.Skip("packages/contracts não disponível neste checkout")
	}
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	if !strings.Contains(src, "METRIC_CATALOG_VERSION = 1;") || CatalogVersion != 1 {
		t.Fatalf("versão do catálogo mudou; atualize collect/catalog.go (CatalogVersion = %d)", CatalogVersion)
	}
	re := regexp.MustCompile(`(?:m|hostM)etric\('([a-z0-9_]+)',\s*\{\s*type:\s*'(\w+)',\s*unit:\s*'(\w+)',\s*labels:\s*\[([^\]]*)\]`)
	found := 0
	for _, m := range re.FindAllStringSubmatch(src, -1) {
		found++
		def, ok := Catalog[m[1]]
		if !ok {
			t.Errorf("métrica %s do catálogo TypeScript ausente em catalog.go", m[1])
			continue
		}
		var labels []string
		for _, l := range strings.Split(m[4], ",") {
			if l = strings.Trim(strings.TrimSpace(l), "'"); l != "" {
				labels = append(labels, l)
			}
		}
		if def.Host != strings.HasPrefix(m[0], "hostMetric(") {
			t.Errorf("%s: escopo diferente do TypeScript", m[1])
		}
		if def.Type != m[2] || def.Unit != m[3] || !slices.Equal(def.Labels, labels) {
			t.Errorf("%s: Go %v/%v/%v, TypeScript %v/%v/%v", m[1], def.Type, def.Unit, def.Labels, m[2], m[3], labels)
		}
	}
	// Teto de séries por banco: a constante e as métricas que a usam.
	if m := regexp.MustCompile(`OBJECT_SERIES_PER_DATABASE = (\d+);`).FindStringSubmatch(src); m == nil || m[1] != strconv.Itoa(ObjectSeriesPerDatabase) {
		t.Errorf("OBJECT_SERIES_PER_DATABASE do TypeScript difere de ObjectSeriesPerDatabase (%d): %v", ObjectSeriesPerDatabase, m)
	}
	if m := regexp.MustCompile(`HOST_SERIES_PER_METRIC = (\d+);`).FindStringSubmatch(src); m == nil || m[1] != strconv.Itoa(HostSeriesPerMetric) {
		t.Errorf("HOST_SERIES_PER_METRIC do TypeScript difere de HostSeriesPerMetric (%d): %v", HostSeriesPerMetric, m)
	}
	for _, chunk := range strings.Split(src, "metric('")[1:] {
		name := chunk[:strings.Index(chunk, "'")]
		body := chunk[:strings.Index(chunk, "}),")]
		want := 0
		if strings.Contains(body, "maxSeriesPerDatabase: OBJECT_SERIES_PER_DATABASE") {
			want = ObjectSeriesPerDatabase
		}
		if def, ok := Catalog[name]; ok && def.MaxPerDatabase != want {
			t.Errorf("%s: teto Go %d, TypeScript %d", name, def.MaxPerDatabase, want)
		}
	}
	if found != len(Catalog) {
		t.Errorf("catálogo TypeScript tem %d métricas, catalog.go tem %d", found, len(Catalog))
	}
}

func TestLabelValue(t *testing.T) {
	if got := LabelValue("vendas\n2026"); got != "vendas?2026" {
		t.Errorf("controle: %q", got)
	}
	if got := LabelValue(""); got != "(sem nome)" {
		t.Errorf("vazio: %q", got)
	}
	long := strings.Repeat("ç", 200)
	if got := LabelValue(long); len([]rune(got)) != 128 {
		t.Errorf("truncar em 128: %d", len([]rune(got)))
	}
	emoji := strings.Repeat("😀", 70) // 2 unidades UTF-16 cada
	if got := LabelValue(emoji); len([]rune(got)) != 64 {
		t.Errorf("UTF-16: %d runas", len([]rune(got)))
	}
	s := Sample("db_active_sessions", 1, map[string]string{"database": LabelValue(emoji)})
	if p := ValidateSample(s); len(p) != 0 {
		t.Errorf("amostra deveria ser válida: %v", p)
	}
	if p := ValidateSample(Sample("db_up", 2, nil)); len(p) == 0 {
		t.Error("bool 2 deveria ser inválido")
	}
	bad := Sample("db_up", 1, map[string]string{"instance_id": "x"})
	if p := ValidateSample(bad); len(p) == 0 {
		t.Error("rótulo reservado deveria ser recusado")
	}
}

func TestTruncateUTF16(t *testing.T) {
	if got := TruncateUTF16("abc", 5); got != "abc" {
		t.Errorf("curto: %q", got)
	}
	if got := TruncateUTF16(strings.Repeat("é", 600), MaxErrorMessage); len([]rune(got)) != MaxErrorMessage {
		t.Errorf("longo: %d runas", len([]rune(got)))
	}
	// Emoji ocupa duas unidades: não pode ser partido ao meio.
	if got := TruncateUTF16("a\U0001F600", 2); got != "a" {
		t.Errorf("emoji: %q", got)
	}
}

func TestValidateCardinality(t *testing.T) {
	var ss []payload.TelemetrySample
	for i := range ObjectSeriesPerDatabase {
		ss = append(ss, Sample("db_table_live_rows", 1, map[string]string{"database": "app", "table": fmt.Sprintf("public.t%d", i)}))
		ss = append(ss, Sample("db_table_live_rows", 1, map[string]string{"database": "outro", "table": fmt.Sprintf("public.t%d", i)}))
	}
	ss = append(ss, Sample("db_active_sessions", 1, map[string]string{"database": "app"}))
	if p := ValidateCardinality(ss); len(p) != 0 {
		t.Fatalf("no limite (por banco) deveria passar: %v", p)
	}
	ss = append(ss, Sample("db_table_live_rows", 1, map[string]string{"database": "app", "table": "public.extra"}))
	if p := ValidateCardinality(ss); len(p) != 1 || !strings.Contains(p[0], "db_table_live_rows tem 21 séries") {
		t.Fatalf("acima do limite: %v", p)
	}
}

func TestQueryDeltasTopN(t *testing.T) {
	prev := map[QueryKey]QueryTotals{}
	cur := map[QueryKey]QueryTotals{}
	for i := range ObjectSeriesPerDatabase + 5 {
		k := QueryKey{"app", fmt.Sprintf("q%02d", i)}
		prev[k] = QueryTotals{Calls: 1, TimeMs: 1}
		cur[k] = QueryTotals{Calls: 2, TimeMs: 1 + float64(i)}
	}
	out := QueryDeltas(prev, cur)
	if p := ValidateCardinality(out); len(p) != 0 {
		t.Fatal(p)
	}
	if len(out) != 3*ObjectSeriesPerDatabase {
		t.Fatalf("esperado top %d com 3 métricas cada, veio %d amostras", ObjectSeriesPerDatabase, len(out))
	}
	for _, s := range out {
		if s.Labels["query_id"] < "q05" {
			t.Errorf("consulta fora do top N enviada: %v", s.Labels)
		}
	}
	if QueryDeltas(nil, cur) != nil {
		t.Error("sem leitura anterior não há delta")
	}
}
