//go:build windows

// Package service integra o agente ao gerenciador de serviços do Windows (SCM). No Linux o
// serviço é do systemd e o processo roda em primeiro plano (service_other.go).
package service

import (
	"context"

	"golang.org/x/sys/windows/svc"
)

// Name é o nome do serviço criado pelo install.ps1.
const Name = "AdvisorAgent"

// IsService informa se o processo foi iniciado pelo SCM.
func IsService() (bool, error) { return svc.IsWindowsService() }

// Run executa fn como serviço: Stop e Shutdown do Windows cancelam o contexto, e fn tem até
// o shutdownTimeout do agente para terminar (o SCM espera enquanto o estado é StopPending).
func Run(fn func(ctx context.Context) int) int {
	h := &handler{fn: fn}
	if err := svc.Run(Name, h); err != nil {
		return 1
	}
	return h.code
}

type handler struct {
	fn   func(ctx context.Context) int
	code int
}

func (h *handler) Execute(_ []string, r <-chan svc.ChangeRequest, s chan<- svc.Status) (bool, uint32) {
	s <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan int, 1)
	go func() { done <- h.fn(ctx) }()
	s <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case c := <-r:
			switch c.Cmd {
			case svc.Interrogate:
				s <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				s <- svc.Status{State: svc.StopPending, WaitHint: 30000}
				cancel()
			}
		case code := <-done:
			h.code = code
			s <- svc.Status{State: svc.Stopped}
			return code != 0, uint32(code)
		}
	}
}
