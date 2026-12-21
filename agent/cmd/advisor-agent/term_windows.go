//go:build windows

package main

import (
	"os"

	"golang.org/x/sys/windows"
)

// readHidden lê uma linha do console sem eco. ok=false: stdin não é console.
func readHidden(f *os.File) (string, bool, error) {
	h := windows.Handle(f.Fd())
	var mode uint32
	if err := windows.GetConsoleMode(h, &mode); err != nil {
		return "", false, nil
	}
	quiet := (mode &^ windows.ENABLE_ECHO_INPUT) | windows.ENABLE_LINE_INPUT | windows.ENABLE_PROCESSED_INPUT
	if err := windows.SetConsoleMode(h, quiet); err != nil {
		return "", true, err
	}
	defer windows.SetConsoleMode(h, mode)
	line, err := readLine(f)
	return line, true, err
}
