package dbsetup

import (
	"strings"
	"testing"
)

func TestNewPolicyPassword(t *testing.T) {
	seen := map[string]bool{}
	for range 200 {
		p, err := NewPolicyPassword()
		if err != nil {
			t.Fatal(err)
		}
		if len(p) != 30 || !meetsPolicy(p) || strings.ContainsAny(p, "'\"~&$`\\ ;|") || seen[p] {
			t.Fatalf("senha fora do esperado (%d caracteres)", len(p))
		}
		seen[p] = true
	}
	for _, weak := range []string{"", "abcdefghij", "AAbb1122", "AAbb11_", "AAbb__--"} {
		if meetsPolicy(weak) {
			t.Errorf("%q não cumpre a política", weak)
		}
	}
}

func TestPickSQLServer(t *testing.T) {
	erp := SQLServer{Instance: "ERP", Port: 50123, TCP: true}
	def := SQLServer{Port: 1433, TCP: true}
	if s, ok := PickSQLServer([]SQLServer{def}, ""); !ok || s != def {
		t.Errorf("uma instância só: %+v %v", s, ok)
	}
	if s, ok := PickSQLServer([]SQLServer{def, erp}, "erp"); !ok || s != erp {
		t.Errorf("pelo nome: %+v %v", s, ok)
	}
	if s, ok := PickSQLServer([]SQLServer{def, erp}, "MSSQLSERVER"); !ok || s != def {
		t.Errorf("instância padrão pelo nome: %+v %v", s, ok)
	}
	if _, ok := PickSQLServer([]SQLServer{def, erp}, ""); ok {
		t.Error("com duas, precisa escolher")
	}
	if _, ok := PickSQLServer([]SQLServer{erp}, "OUTRA"); ok {
		t.Error("nome que não existe")
	}
}
