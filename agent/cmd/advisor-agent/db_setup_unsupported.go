//go:build !linux && !windows

package main

import "errors"

func elevatedOS() bool { return false }

func restartAgentOS() error { return errors.New("só no Linux e no Windows") }
