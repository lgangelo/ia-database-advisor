package main

import (
	"log/slog"

	"advisor/agent/internal/app"
	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/config"
	"advisor/agent/internal/credentials"
)

// registerCollectors liga ao scheduler os coletores dos bancos cadastrados com "db add".
// Um banco com problema não impede os outros. Devolve as funções que fecham as conexões.
//
// O intervalo vem do cadastro local; quando a config remota (E09-05) estiver ligada no agente,
// ela passa a mandar (o intervalo já chega limitado pela política da organização).
func registerCollectors(a *app.App, cfg config.Config, log *slog.Logger, version string) []func() error {
	entries, err := credentials.Open(cfg.DataDir).List()
	if err != nil {
		log.Error("não foi possível ler os bancos cadastrados; nenhuma coleta", "err", err)
		return nil
	}
	var closers []func() error
	for _, e := range entries {
		if e.Engine != "sqlserver" {
			log.Warn("engine ainda não suportada; banco ignorado", "instance_ref", e.InstanceRef, "engine", e.Engine)
			continue
		}
		db, err := sqlserver.Open(targetOf(e))
		if err != nil {
			log.Error("banco ignorado: parâmetros de conexão inválidos", "instance_ref", e.InstanceRef, "err", err)
			continue
		}
		col, err := sqlserver.New(sqlserver.Options{InstanceRef: e.InstanceRef, Querier: db, Log: log})
		if err != nil {
			_ = db.Close()
			log.Error("banco ignorado", "instance_ref", e.InstanceRef, "err", err)
			continue
		}
		ok := true
		for _, t := range col.Tasks(a.Store(), version, e.Interval()) {
			if err := a.AddTask(t); err != nil {
				log.Error("banco ignorado", "instance_ref", e.InstanceRef, "err", err)
				ok = false
				break
			}
		}
		closers = append(closers, db.Close)
		if ok {
			a.Session().AddCollectorStatus(col.HeartbeatStatuses)
			log.Info("coletor SQL Server registrado", "instance_ref", e.InstanceRef, "name", e.Name, "interval", e.Interval().String())
		}
	}
	return closers
}
