// Package fsperm aplica as permissões dos arquivos privados do agente (credencial e buffer).
//
// Fora do Windows, o diretório de dados fica 0700 e os arquivos 0600 mesmo quando já existiam
// com permissão mais aberta (criados à mão, por outra versão ou restaurados de backup): só o
// MkdirAll/OpenFile com modo não basta, porque o modo só vale para o que é criado agora. No
// Windows as permissões são a ACL que o instalador aplica (E09-20); aqui nada é feito.
package fsperm

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"runtime"
)

// PrivateDir cria dir (0700) se faltar e força 0700 se ele já existia. Recusa link simbólico e
// diretório compartilhado (bit sticky, como /tmp): um dataDir mal configurado nunca vira
// "chmod 0700 /tmp".
func PrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	switch {
	case fi.Mode()&fs.ModeSymlink != 0:
		return fmt.Errorf("%s é um link simbólico; use um diretório próprio do agente", dir)
	case !fi.IsDir():
		return fmt.Errorf("%s não é um diretório", dir)
	case fi.Mode()&fs.ModeSticky != 0:
		return fmt.Errorf("%s é um diretório compartilhado (como /tmp); use um diretório próprio do agente", dir)
	}
	if fi.Mode().Perm() != 0o700 {
		return os.Chmod(dir, 0o700)
	}
	return nil
}

// PrivateFile força 0600 em path, se ele existir. Recusa o que não for arquivo comum (link
// simbólico, por exemplo: o chmod iria para o destino).
func PrivateFile(path string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	fi, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("%s não é um arquivo comum", path)
	}
	if fi.Mode().Perm() != 0o600 {
		return os.Chmod(path, 0o600)
	}
	return nil
}
