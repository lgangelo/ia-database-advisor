package sqlserver

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

type fakeSQLError int32

func (e fakeSQLError) Error() string         { return fmt.Sprintf("mssql: erro %d", int32(e)) }
func (e fakeSQLError) SQLErrorNumber() int32 { return int32(e) }

func TestClassify(t *testing.T) {
	cases := []struct {
		err  error
		code string
	}{
		{fakeSQLError(18456), CodeAuthFailed},
		{fakeSQLError(300), CodePermissionDenied},
		{&CollectError{Collector: "sqlserver.waits", Err: fakeSQLError(297)}, CodePermissionDenied},
		{fakeSQLError(208), CodeQuery},
		{context.DeadlineExceeded, CodeTimeout},
		{&net.OpError{Op: "dial", Err: errors.New("recusada")}, CodeConnection},
		{errors.New("outra coisa"), CodeQuery},
	}
	for _, c := range cases {
		code, msg := Classify(c.err)
		if code != c.code || msg == "" {
			t.Errorf("%v: %s %q, esperado %s", c.err, code, msg, c.code)
		}
	}
	if code, _ := Classify(nil); code != "" {
		t.Error("nil")
	}
}

// negativeSerialDER monta um certificado com número de série negativo, como o autoassinado que o
// SQL Server 2017 gera: cria um com serial 0x7f01… e troca o primeiro byte por 0x80 (mesmo
// tamanho, DER ainda mínimo, agora negativo).
func negativeSerialDER(t *testing.T) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial := new(big.Int).SetBytes([]byte{0x7f, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07})
	tmpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "SSL_Self_Signed_Fallback"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	i := bytes.Index(der, serial.Bytes())
	if i < 0 || bytes.Index(der[i+1:], serial.Bytes()) >= 0 {
		t.Fatal("serial não encontrado uma única vez no DER")
	}
	der[i] = 0x80
	return der
}

// O texto que o Classify procura é o que o crypto/x509 devolve de fato (sem a opção do binário
// do agente, este pacote de teste recusa o certificado), e o erro vira a mensagem explicada.
func TestClassifyNegativeSerial(t *testing.T) {
	_, perr := x509.ParseCertificate(negativeSerialDER(t))
	switch {
	case perr == nil:
		// Build de integração, com x509negativeserial=1 (integration_test.go): só a classificação.
		perr = errors.New(negativeSerial)
	case !strings.Contains(perr.Error(), negativeSerial):
		t.Fatalf("crypto/x509 mudou o erro do serial negativo: %v", perr)
	}
	// Como o go-mssqldb e o crypto/tls embrulham (com %v, sem Unwrap).
	err := &CollectError{Collector: "sqlserver.instance",
		Err: fmt.Errorf("TLS Handshake failed: %v", errors.New("tls: failed to parse certificate from server: "+perr.Error()))}
	code, msg := Classify(err)
	if code != CodeConnection || msg != MsgNegativeSerial || !strings.Contains(msg, "número de série negativo") {
		t.Fatalf("%s %q", code, msg)
	}
}
