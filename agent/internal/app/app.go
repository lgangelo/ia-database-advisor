// Package app monta o agente: configuração → buffer → transporte → scheduler, e cuida da
// parada ordenada.
//
// Estado atual (E09-07..09): o agente sobe, drena o buffer para a plataforma e faz a
// manutenção do buffer. Ainda não há coletores (E09-10), enrollment (E09-02) nem assinatura
// HMAC (E09-03): o ponto de assinatura é o transport.Signer recebido em New.
package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/config"
	"advisor/agent/internal/scheduler"
	"advisor/agent/internal/transport"
)

// PlatformRoutes liga o tipo de lote ao caminho da API, conforme a tabela de
// docs/API_CONTRACTS.md §2.2. Provisório: será substituído pelo que os schemas do agente
// (E09-01) definirem. Tipo sem rota fica guardado no buffer (não é descartado).
var PlatformRoutes = transport.Routes{
	"telemetry":         "/agent/v1/telemetry",
	"heartbeat":         "/agent/v1/heartbeat",
	"capabilities":      "/agent/v1/capabilities",
	"collection-status": "/agent/v1/collection-status",
	"events":            "/agent/v1/events",
}

// Nomes das tarefas periódicas.
const (
	TaskFlush = "buffer.flush"
	TaskPrune = "buffer.prune"
)

// pruneInterval: frequência da limpeza por idade.
const pruneInterval = 10 * time.Minute

// flushTimeout: prazo de uma execução do flush inteiro.
const flushTimeout = 5 * time.Minute

// maxFlushRounds limita quantos lotes de BatchSize uma execução de flush drena seguidos.
const maxFlushRounds = 10

// App é o agente montado.
type App struct {
	cfg   config.Config
	log   *slog.Logger
	store *buffer.Store
	sched *scheduler.Scheduler
	fwd   *transport.Forwarder
}

// New monta o agente. signer pode ser nil (sem assinatura, até o enrollment existir).
func New(cfg config.Config, log *slog.Logger, version string, signer transport.Signer) (*App, error) {
	store, err := buffer.Open(cfg.DataDir, buffer.Options{MaxBytes: cfg.Buffer.MaxBytes, MaxAge: cfg.Buffer.MaxAge.D()})
	if err != nil {
		return nil, err
	}
	client, err := transport.NewClient(transport.ClientOptions{
		BaseURL:        cfg.PlatformURL,
		RequestTimeout: cfg.Transport.RequestTimeout.D(),
		Signer:         signer,
		Version:        version,
	})
	if err != nil {
		_ = store.Close()
		return nil, err
	}
	a := &App{
		cfg:   cfg,
		log:   log,
		store: store,
		sched: scheduler.New(log, cfg.Scheduler.Jitter),
		fwd: &transport.Forwarder{
			Queue:     store,
			Sender:    client,
			Router:    PlatformRoutes,
			Breaker:   transport.NewBreaker(cfg.Transport.BreakerFailures, cfg.Transport.BreakerCooldown.D(), nil),
			Backoff:   transport.Backoff{Base: cfg.Transport.BackoffBase.D(), Max: cfg.Transport.BackoffMax.D()},
			Log:       log,
			BatchSize: 20,
		},
	}
	tasks := []scheduler.Task{
		// O flush pode levar vários requests; o prazo de cada um é o requestTimeout.
		{Name: TaskFlush, Interval: cfg.Transport.FlushInterval.D(), Timeout: flushTimeout, Run: a.flush},
		{Name: TaskPrune, Interval: pruneInterval, Run: a.prune},
	}
	for _, t := range tasks {
		if err := a.sched.Add(t); err != nil {
			_ = store.Close()
			return nil, err
		}
	}
	return a, nil
}

// Store expõe o buffer (coletores gravam nele; testes também).
func (a *App) Store() *buffer.Store { return a.store }

// Run roda até ctx ser cancelado (SIGINT/SIGTERM) e então para em ordem: deixa de agendar,
// espera as tarefas em andamento até ShutdownTimeout, cancela o que sobrar e fecha o buffer.
// Lote em envio interrompido continua no buffer e sai na próxima execução.
func (a *App) Run(ctx context.Context) error {
	st, err := a.store.Stats(ctx)
	if err != nil {
		_ = a.store.Close()
		return fmt.Errorf("ler buffer: %w", err)
	}
	a.log.Info("agente iniciado",
		"platform", hostOf(a.cfg.PlatformURL),
		"data_dir", a.cfg.DataDir,
		"buffer_items", st.Items,
		"buffer_bytes", st.Bytes,
		"buffer_max_bytes", a.cfg.Buffer.MaxBytes,
		"buffer_max_age", a.cfg.Buffer.MaxAge.D().String(),
	)
	a.log.Info("nenhum coletor disponível nesta versão; o agente só envia o que estiver no buffer")

	a.sched.Start(ctx)
	<-ctx.Done()
	a.log.Info("parando o agente", "timeout", a.cfg.ShutdownTimeout.D().String())

	stopCtx, cancel := context.WithTimeout(context.Background(), a.cfg.ShutdownTimeout.D())
	defer cancel()
	stopErr := a.sched.Stop(stopCtx)
	if stopErr != nil {
		a.log.Warn("tarefas interrompidas pelo prazo de parada; lotes pendentes continuam no buffer", "err", stopErr)
	}
	if err := a.store.Close(); err != nil {
		return fmt.Errorf("fechar buffer: %w", err)
	}
	a.log.Info("agente parado")
	return nil
}

func (a *App) flush(ctx context.Context) error {
	for range maxFlushRounds {
		st, err := a.fwd.Flush(ctx)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil // parada do agente ou prazo da tarefa; o que faltou sai na próxima
			}
			return err
		}
		if st.Delivered > 0 || st.Rejected > 0 {
			a.log.Debug("lotes enviados", "delivered", st.Delivered, "rejected", st.Rejected)
		}
		if st.Delivered+st.Rejected < a.fwd.BatchSize {
			return nil
		}
	}
	return nil
}

func (a *App) prune(ctx context.Context) error {
	n, err := a.store.Prune(ctx)
	if err != nil {
		return err
	}
	st, err := a.store.Stats(ctx)
	if err != nil {
		return err
	}
	if n > 0 {
		a.log.Warn("lotes descartados por idade máxima do buffer", "dropped", n, "max_age", a.cfg.Buffer.MaxAge.D().String())
	}
	a.log.Info("estado do buffer", "items", st.Items, "bytes", st.Bytes, "dropped", st.Dropped)
	return nil
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Host
}
