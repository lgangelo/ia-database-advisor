package main

import (
	"log/slog"
	"time"

	"advisor/agent/internal/app"
	"advisor/agent/internal/backupjobs"
	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/sqlserver"
	"advisor/agent/internal/config"
	"advisor/agent/internal/consent"
	"advisor/agent/internal/credentials"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/scheduler"
)

// registerCollectors liga ao scheduler os coletores dos bancos cadastrados com "db add".
// Um banco com problema não impede os outros. Devolve as funções que fecham as conexões.
//
// O intervalo vem da config remota (E09-05), limitado pelo mínimo e máximo dela e pelo contrato;
// o do cadastro local (db add -interval) é o padrão enquanto a config não chega ou não cita o banco.
func registerCollectors(a *app.App, cfg config.Config, log *slog.Logger, version string) []func() error {
	entries, err := credentials.Open(cfg.DataDir).List()
	if err != nil {
		log.Error("não foi possível ler os bancos cadastrados; nenhuma coleta", "err", err)
		return nil
	}
	// Texto das consultas (D-25): decide a cada ciclo, então ligar ou desligar não pede reinício.
	gate := &consent.Gate{Store: consent.Open(cfg.DataDir), Config: a.Session().Config, Log: log}
	a.Session().QueryTextConsents = gate.Report
	a.AllowQueryTexts(gate.AllowItem)
	var closers []func() error
	for _, e := range entries {
		// Antes de abrir a conexão: um banco com problema continua com a autorização declarada no
		// heartbeat. Fora da lista, a plataforma entenderia que foi desligado e apagaria os textos.
		gate.Register(e.InstanceRef, consent.Target(e))
		var (
			closeDB func() error
			tasks   []scheduler.Task
			status  func() []payload.CollectorStatus
			err     error
		)
		switch e.Engine {
		case "sqlserver":
			closeDB, tasks, status, err = sqlServerTasks(a, e, gate, log, version)
		case "postgresql":
			closeDB, tasks, status, err = postgreSQLTasks(a, e, gate, log, version)
		case "oracle":
			closeDB, tasks, status, err = oracleTasks(a, e, gate, log, version)
		default:
			log.Warn("engine ainda não suportada; banco ignorado", "instance_ref", e.InstanceRef, "engine", e.Engine)
			continue
		}
		if err != nil {
			log.Error("banco ignorado", "instance_ref", e.InstanceRef, "engine", e.Engine, "err", err)
			continue
		}
		closers = append(closers, closeDB)
		ok := true
		for _, t := range tasks {
			if err := a.AddTask(t); err != nil {
				log.Error("banco ignorado", "instance_ref", e.InstanceRef, "err", err)
				ok = false
				break
			}
		}
		if ok {
			a.Session().AddCollectorStatus(status)
			log.Info("coletor registrado", "engine", e.Engine, "instance_ref", e.InstanceRef, "name", e.Name, "interval", e.Interval().String())
		}
	}
	return closers
}

func sqlServerTasks(a *app.App, e credentials.Entry, gate *consent.Gate, log *slog.Logger, version string) (func() error, []scheduler.Task, func() []payload.CollectorStatus, error) {
	db, err := sqlserver.Open(targetOf(e))
	if err != nil {
		return nil, nil, nil, err
	}
	col, err := sqlserver.New(sqlserver.Options{InstanceRef: e.InstanceRef, Querier: db, Log: log, Blocking: a.Session().BlockingSessions, QueryTexts: queryTexts(gate, e)})
	if err != nil {
		_ = db.Close()
		return nil, nil, nil, err
	}
	return db.Close, col.Tasks(a.Store(), version, e.Interval(), intervalFn(a, e)), col.HeartbeatStatuses, nil
}

// readBackups lê as rotinas de backup a cada ciclo lento: cadastrar uma não exige reiniciar.
func readBackups() ([]backupjobs.Reading, error) {
	return backupjobs.Read(backupjobs.Dir(), time.Now())
}

// queryTexts: autorização vigente do banco para o texto das consultas, lida a cada ciclo lento.
func queryTexts(gate *consent.Gate, e credentials.Entry) func() string {
	return func() string { return gate.Allowed(e.InstanceRef) }
}

// intervalFn: intervalo vigente do banco, lido a cada agendamento.
func intervalFn(a *app.App, e credentials.Entry) func() time.Duration {
	return func() time.Duration { return a.Session().CollectionInterval(e.InstanceRef, e.Interval()) }
}

func postgreSQLTasks(a *app.App, e credentials.Entry, gate *consent.Gate, log *slog.Logger, version string) (func() error, []scheduler.Task, func() []payload.CollectorStatus, error) {
	db, err := postgresql.Open(pgTargetOf(e))
	if err != nil {
		return nil, nil, nil, err
	}
	col, err := postgresql.New(postgresql.Options{InstanceRef: e.InstanceRef, Querier: db, Log: log, Backups: readBackups, Blocking: a.Session().BlockingSessions, QueryTexts: queryTexts(gate, e)})
	if err != nil {
		_ = db.Close()
		return nil, nil, nil, err
	}
	return db.Close, col.Tasks(a.Store(), version, e.Interval(), intervalFn(a, e)), col.HeartbeatStatuses, nil
}

func oracleTasks(a *app.App, e credentials.Entry, gate *consent.Gate, log *slog.Logger, version string) (func() error, []scheduler.Task, func() []payload.CollectorStatus, error) {
	db, err := oracle.Open(oraTargetOf(e))
	if err != nil {
		return nil, nil, nil, err
	}
	col, err := oracle.New(oracle.Options{InstanceRef: e.InstanceRef, Querier: db, Log: log, Backups: readBackups, QueryTexts: queryTexts(gate, e)})
	if err != nil {
		_ = db.Close()
		return nil, nil, nil, err
	}
	return db.Close, col.Tasks(a.Store(), version, e.Interval(), intervalFn(a, e)), col.HeartbeatStatuses, nil
}
