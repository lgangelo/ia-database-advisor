//go:build !linux && !windows

package main

import "os"

// readHidden: sem suporte a terminal neste sistema; use -password-stdin.
func readHidden(*os.File) (string, bool, error) { return "", false, nil }
