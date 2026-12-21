package sqlserver

import (
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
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
	if !strings.Contains(src, "METRIC_CATALOG_VERSION = 1;") || catalogVersion != 1 {
		t.Fatalf("versão do catálogo mudou; atualize catalog.go (catalogVersion = %d)", catalogVersion)
	}
	re := regexp.MustCompile(`metric\('([a-z0-9_]+)',\s*\{\s*type:\s*'(\w+)',\s*unit:\s*'(\w+)',\s*labels:\s*\[([^\]]*)\]`)
	found := 0
	for _, m := range re.FindAllStringSubmatch(src, -1) {
		found++
		def, ok := catalog[m[1]]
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
		if def.Type != m[2] || def.Unit != m[3] || !slices.Equal(def.Labels, labels) {
			t.Errorf("%s: Go %v/%v/%v, TypeScript %v/%v/%v", m[1], def.Type, def.Unit, def.Labels, m[2], m[3], labels)
		}
	}
	if found != len(catalog) {
		t.Errorf("catálogo TypeScript tem %d métricas, catalog.go tem %d", found, len(catalog))
	}
}

func TestLabelValue(t *testing.T) {
	if got := labelValue("vendas\n2026"); got != "vendas?2026" {
		t.Errorf("controle: %q", got)
	}
	if got := labelValue(""); got != "(sem nome)" {
		t.Errorf("vazio: %q", got)
	}
	long := strings.Repeat("ç", 200)
	if got := labelValue(long); len([]rune(got)) != 128 {
		t.Errorf("truncar em 128: %d", len([]rune(got)))
	}
	emoji := strings.Repeat("😀", 70) // 2 unidades UTF-16 cada
	if got := labelValue(emoji); len([]rune(got)) != 64 {
		t.Errorf("UTF-16: %d runas", len([]rune(got)))
	}
	s := sample("db_active_sessions", 1, map[string]string{"database": labelValue(emoji)})
	if p := ValidateSample(s); len(p) != 0 {
		t.Errorf("amostra deveria ser válida: %v", p)
	}
	if p := ValidateSample(sample("db_up", 2, nil)); len(p) == 0 {
		t.Error("bool 2 deveria ser inválido")
	}
	bad := sample("db_up", 1, map[string]string{"instance_id": "x"})
	if p := ValidateSample(bad); len(p) == 0 {
		t.Error("rótulo reservado deveria ser recusado")
	}
}
