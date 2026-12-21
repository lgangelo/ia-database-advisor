package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVersionFlag(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"-version"}, &out, &errb); code != 0 {
		t.Fatalf("código %d: %s", code, errb.String())
	}
	if !strings.HasPrefix(out.String(), "advisor-agent ") {
		t.Fatalf("saída: %q", out.String())
	}
}

func TestCheckConfig(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "agent.json")
	content := `{"platformUrl":"https://advisor-app.exemplo.com.br","dataDir":"` + filepath.ToSlash(dir) + `"}`
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	if code := run([]string{"-config", p, "-check-config"}, &out, &errb); code != 0 {
		t.Fatalf("código %d: %s", code, errb.String())
	}

	bad := filepath.Join(dir, "ruim.json")
	_ = os.WriteFile(bad, []byte(`{"platformUrl":"http://exemplo.com.br","dataDir":"`+filepath.ToSlash(dir)+`"}`), 0o600)
	errb.Reset()
	if code := run([]string{"-config", bad, "-check-config"}, &out, &errb); code != 2 {
		t.Fatalf("configuração inválida deveria sair com 2, saiu %d", code)
	}
	if !strings.Contains(errb.String(), "platformUrl") {
		t.Fatalf("mensagem deveria apontar o campo: %s", errb.String())
	}
}

func TestUnknownFlag(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"-nao-existe"}, &out, &errb); code != 2 {
		t.Fatalf("código %d", code)
	}
}

const enrollResponse = `{"schemaVersion":1,"agentId":"0193f6c2-7a1b-7c3d-8e4f-0123456789ab","credential":{"type":"secret","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"},"heartbeatIntervalSeconds":30}`

func writeConfig(t *testing.T, url string) (cfgPath, dataDir string) {
	t.Helper()
	dir := t.TempDir()
	dataDir = filepath.Join(dir, "data")
	cfgPath = filepath.Join(dir, "agent.json")
	content := `{"platformUrl":"` + url + `","dataDir":"` + filepath.ToSlash(dataDir) + `"}`
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return cfgPath, dataDir
}

func TestEnrollSavesCredentialWithoutPrintingIt(t *testing.T) {
	var gotReq map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent/v1/enroll" || r.Header.Get("Authorization") != "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotReq)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, enrollResponse)
	}))
	defer srv.Close()
	cfgPath, dataDir := writeConfig(t, srv.URL)
	env := map[string]string{TokenEnv: "aet_QQQQQQQQQQQQQQQQQQQQabcdefghij_-0123456789k"}
	var out, errb bytes.Buffer
	code := runEnroll([]string{"-config", cfgPath}, &out, &errb, func(k string) string { return env[k] })
	if code != 0 {
		t.Fatalf("código %d: %s", code, errb.String())
	}
	if gotReq["enrollmentToken"] != env[TokenEnv] || gotReq["schemaVersion"] != float64(1) {
		t.Fatalf("request: %v", gotReq)
	}
	b, err := os.ReadFile(filepath.Join(dataDir, "identity.json"))
	if err != nil || !strings.Contains(string(b), "0193f6c2-7a1b-7c3d-8e4f-0123456789ab") {
		t.Fatalf("credencial não gravada: %v", err)
	}
	if strings.Contains(out.String()+errb.String(), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8") {
		t.Fatal("segredo impresso na saída")
	}
}

func TestEnrollRejectedToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"status":401,"code":"AGENT_ENROLLMENT_INVALID"}`)
	}))
	defer srv.Close()
	cfgPath, _ := writeConfig(t, srv.URL)
	var out, errb bytes.Buffer
	if code := runEnroll([]string{"-config", cfgPath, "-token", "aet_x"}, &out, &errb, func(string) string { return "" }); code != 1 {
		t.Fatalf("código %d", code)
	}
	if !strings.Contains(errb.String(), "já usado") {
		t.Fatalf("mensagem: %s", errb.String())
	}
	if code := runEnroll([]string{"-config", cfgPath}, &out, &errb, func(string) string { return "" }); code != 2 {
		t.Fatalf("sem token deveria sair com 2, saiu %d", code)
	}
}

func TestRunWithoutCredentialExits3(t *testing.T) {
	cfgPath, _ := writeConfig(t, "https://advisor-app.exemplo.com.br")
	var out, errb bytes.Buffer
	if code := run([]string{"-config", cfgPath}, &out, &errb); code != 3 {
		t.Fatalf("código %d: %s", code, errb.String())
	}
	if !strings.Contains(errb.String(), "enroll") {
		t.Fatalf("mensagem deveria indicar o enroll: %s", errb.String())
	}
}
