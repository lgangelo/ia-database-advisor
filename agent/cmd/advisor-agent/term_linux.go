//go:build linux

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// readHidden lê uma linha do terminal sem eco. ok=false: stdin não é terminal.
func readHidden(f *os.File) (string, bool, error) {
	fd := int(f.Fd())
	old, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err != nil {
		return "", false, nil
	}
	quiet := *old
	quiet.Lflag &^= unix.ECHO
	quiet.Lflag |= unix.ICANON | unix.ISIG
	if err := unix.IoctlSetTermios(fd, unix.TCSETS, &quiet); err != nil {
		return "", true, err
	}
	defer unix.IoctlSetTermios(fd, unix.TCSETS, old)
	line, err := readLine(f)
	return line, true, err
}
