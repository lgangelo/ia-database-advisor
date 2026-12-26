//go:build windows

package credentials

import (
	"encoding/base64"
	"errors"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"

	"advisor/agent/internal/service"
)

const schemeDPAPI = "dpapi-machine"

// entropy separa estes blobs de outros dados DPAPI da máquina.
var entropy = []byte("advisor-agent/db-credential/v1")

func blob(b []byte) *windows.DataBlob {
	if len(b) == 0 {
		return &windows.DataBlob{}
	}
	return &windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
}

func takeBlob(out *windows.DataBlob) []byte {
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...)
}

// seal cifra com DPAPI no escopo da máquina: o serviço (conta virtual NT SERVICE\AdvisorAgent)
// consegue abrir o que o administrador gravou. Quem pode ler o arquivo é limitado pela ACL.
func seal(_, _ string, plain string) (sealedSecret, error) {
	var out windows.DataBlob
	flags := uint32(windows.CRYPTPROTECT_LOCAL_MACHINE | windows.CRYPTPROTECT_UI_FORBIDDEN)
	if err := windows.CryptProtectData(blob([]byte(plain)), nil, blob(entropy), 0, nil, flags, &out); err != nil {
		return sealedSecret{}, err
	}
	return sealedSecret{Scheme: schemeDPAPI, Data: base64.StdEncoding.EncodeToString(takeBlob(&out))}, nil
}

func unseal(_, _ string, s sealedSecret) (string, error) {
	if s.Scheme != schemeDPAPI {
		return "", errors.New("formato de senha de outro sistema operacional; rode \"advisor-agent db add\" de novo")
	}
	raw, err := base64.StdEncoding.DecodeString(s.Data)
	if err != nil {
		return "", err
	}
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(blob(raw), nil, blob(entropy), 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return "", err
	}
	return string(takeBlob(&out)), nil
}

// protect deixa o arquivo só para SYSTEM, Administradores, a conta que rodou "db add" e, com
// leitura, a conta virtual do serviço (NT SERVICE\AdvisorAgent, criada pelo instalador). DACL
// protegida: sem herança do %ProgramData%, que dá leitura a Usuários.
func protect(f *os.File, _ string) error {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sddl := "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + tu.User.Sid.String() + ")"
	// Sem o serviço instalado (desenvolvimento, testes) a conta virtual não existe: só fica sem ela.
	if sid, _, _, err := windows.LookupSID("", `NT SERVICE\`+service.Name); err == nil {
		sddl += "(A;;FR;;;" + sid.String() + ")"
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(f.Name(), windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}
