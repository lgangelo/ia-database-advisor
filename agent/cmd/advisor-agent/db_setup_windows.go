//go:build windows

package main

import (
	"errors"
	"fmt"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"advisor/agent/internal/service"
)

// elevatedOS diz se o processo roda como administrador.
func elevatedOS() bool { return windows.GetCurrentProcessToken().IsElevated() }

// restartAgentOS para o serviço, espera terminar e inicia de novo.
func restartAgentOS() error {
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(service.Name)
	if err != nil {
		return fmt.Errorf("serviço %s: %w", service.Name, err)
	}
	defer s.Close()
	if _, err := s.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return err
	}
	for deadline := time.Now().Add(40 * time.Second); ; time.Sleep(300 * time.Millisecond) {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == svc.Stopped {
			return s.Start()
		}
		if time.Now().After(deadline) {
			return errors.New("o serviço não parou a tempo")
		}
	}
}
