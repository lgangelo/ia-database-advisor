package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"runtime/debug"
	"strings"
	"testing"
	"time"
)

// O binário do agente aceita o certificado autoassinado do SQL Server 2017, que tem número de
// série negativo (//go:debug x509negativeserial=1 em main.go). O mesmo certificado é recusado nos
// outros pacotes (sqlserver.TestClassifyNegativeSerial). Se o Go remover a opção, este teste quebra.
func TestAcceptsNegativeSerialCertificate(t *testing.T) {
	bi, ok := debug.ReadBuildInfo()
	if !ok {
		t.Fatal("sem build info")
	}
	found := false
	for _, s := range bi.Settings {
		if s.Key == "DefaultGODEBUG" && strings.Contains(","+s.Value+",", ",x509negativeserial=1,") {
			found = true
		}
	}
	if !found {
		t.Fatal("DefaultGODEBUG sem x509negativeserial=1")
	}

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
	if i < 0 {
		t.Fatal("serial não encontrado no DER")
	}
	der[i] = 0x80
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("certificado com serial negativo recusado: %v", err)
	}
	if cert.SerialNumber.Sign() >= 0 {
		t.Fatalf("serial deveria ser negativo: %v", cert.SerialNumber)
	}
}
