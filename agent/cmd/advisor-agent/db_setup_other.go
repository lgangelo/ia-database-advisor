//go:build !linux

package main

import (
	"context"
	"errors"
	"runtime"

	"advisor/agent/internal/dbsetup"
)

const goos = runtime.GOOS

func runAsOwnerOS(context.Context, dbsetup.Server, string) (string, error) {
	return "", errors.New("db setup do PostgreSQL é só para Linux por enquanto")
}

func ownerShellOS(context.Context, dbsetup.Server, string, string, ...string) (string, error) {
	return "", errors.New("só no Linux")
}

func restartAgentOS() error { return errors.New("só no Linux") }
