//go:build !windows

// Package service integra o agente ao gerenciador de serviços do Windows. Fora do Windows (o
// systemd cuida do serviço no Linux) o processo roda em primeiro plano.
package service

import "context"

// Name é o nome do serviço (usado só no Windows).
const Name = "AdvisorAgent"

// IsService é sempre falso fora do Windows.
func IsService() (bool, error) { return false, nil }

// Run executa fn diretamente.
func Run(fn func(ctx context.Context) int) int { return fn(context.Background()) }
