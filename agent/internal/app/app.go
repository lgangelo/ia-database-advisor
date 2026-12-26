// Package app monta o agente: configuração → buffer → transporte → scheduler, e cuida da
// parada ordenada.
//
// Estado atual: o agente usa a credencial do enrollment para assinar tudo (ADV1-HMAC-SHA256),
// manda heartbeat, busca a config remota e drena o buffer de telemetria. Ainda não há
// coletores (E09-10): sem eles, nada novo entra no buffer.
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
	"advisor/agent/internal/identity"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/platform"
	"advisor/agent/internal/scheduler"
	"advisor/agent/internal/transport"
)

// PlatformRoutes liga o tipo de lote bufferizado ao caminho do Agent Gateway. Heartbeat e
// config não passam pelo buffer (são estado, não histórico). Tipo sem rota fica no buffer.
var PlatformRoutes = transport.Routes{
	string(payload.KindTelemetry):     platform.PathTelemetry,
	string(payload.KindHostTelemetry): platform.PathTelemetry,
	string(payload.KindQueryText):     platform.PathTelemetry,
}

// Nomes das tarefas periódicas.
const (
	TaskFlush     = "buffer.flush"
	TaskPrune     = "buffer.prune"
	TaskHeartbeat = "platform.heartbeat"
)

// pruneInterval: frequência da limpeza por idade.
const pruneInterval = 10 * time.Minute

// flushTimeout: prazo de uma execução do flush inteiro.
const flushTimeout = 5 * time.Minute

// maxFlushRounds limita quantos lotes de BatchSize uma execução de flush drena seguidos.
const maxFlushRounds = 10

// App é o agente montado.
type App struct {
	cfg     config.Config
	log     *slog.Logger
	agentID string
	store   *buffer.Store
	sched   *scheduler.Scheduler
	fwd     *transport.Forwarder
	session *platform.Session

	collectorTasks int
}

// New monta o agente com a credencial do enrollment. hostname vai no heartbeat.
func New(cfg config.Config, log *slog.Logger, version, hostname string, id identity.Identity) (*App, error) {
	if err := id.Validate(); err != nil {
		return nil, err
	}
	store, err := buffer.Open(cfg.DataDir, buffer.Options{MaxBytes: cfg.Buffer.MaxBytes, MaxAge: cfg.Buffer.MaxAge.D()})
	if err != nil {
		return nil, err
	}
	client, err := transport.NewClient(transport.ClientOptions{
		BaseURL:        cfg.PlatformURL,
		RequestTimeout: cfg.Transport.RequestTimeout.D(),
		Signer:         identity.Signer{ID: id},
		Version:        version,
	})
	if err != nil {
		_ = store.Close()
		return nil, err
	}
	// Um circuit breaker só para heartbeat e telemetria: os dois dependem da mesma plataforma.
	breaker := transport.NewBreaker(cfg.Transport.BreakerFailures, cfg.Transport.BreakerCooldown.D(), nil)
	a := &App{
		cfg:     cfg,
		log:     log,
		agentID: id.AgentID,
		store:   store,
		sched:   scheduler.New(log, cfg.Scheduler.Jitter),
		fwd: &transport.Forwarder{
			Queue:       store,
			Sender:      client,
			Router:      PlatformRoutes,
			Breaker:     breaker,
			Backoff:     transport.Backoff{Base: cfg.Transport.BackoffBase.D(), Max: cfg.Transport.BackoffMax.D()},
			Log:         log,
			BatchSize:   20,
			OnDelivered: platform.TelemetryDelivered(log),
			Optional:    map[string]bool{string(payload.KindHostTelemetry): true, string(payload.KindQueryText): true},
			// Até AllowQueryTexts dizer quem autoriza, nenhum texto de consulta sai (D-25).
			Allow: func(it buffer.Item) bool { return it.Kind != string(payload.KindQueryText) },
		},
		session: &platform.Session{
			Client:   client,
			Breaker:  breaker,
			Log:      log,
			Version:  version,
			Hostname: hostname,
			Started:  time.Now(),
			Buffer:   store.Stats,
		},
	}
	tasks := []scheduler.Task{
		// O flush pode levar vários requests; o prazo de cada um é o requestTimeout.
		{Name: TaskFlush, Interval: cfg.Transport.FlushInterval.D(), Timeout: flushTimeout, Run: a.flush},
		{Name: TaskPrune, Interval: pruneInterval, Run: a.prune},
		{
			Name:       TaskHeartbeat,
			Interval:   platform.DefaultHeartbeatInterval,
			IntervalFn: a.session.HeartbeatInterval,
			Timeout:    2 * cfg.Transport.RequestTimeout.D(),
			Run:        a.session.Heartbeat,
		},
	}
	for _, t := range tasks {
		if err := a.sched.Add(t); err != nil {
			_ = store.Close()
			return nil, err
		}
	}
	return a, nil
}

// AddTask registra uma tarefa periódica extra (ponto de extensão dos coletores). Só antes de Run.
func (a *App) AddTask(t scheduler.Task) error {
	if err := a.sched.Add(t); err != nil {
		return err
	}
	a.collectorTasks++
	return nil
}

// AddHostTask registra a coleta do servidor. Não conta como banco cadastrado.
func (a *App) AddHostTask(t scheduler.Task) error { return a.sched.Add(t) }

// Store expõe o buffer (coletores gravam nele; testes também).
func (a *App) Store() *buffer.Store { return a.store }

// Session expõe a sessão com a plataforma (config remota recebida; testes).
func (a *App) Session() *platform.Session { return a.session }

// AllowQueryTexts define quem autoriza, na hora do envio, um lote com texto das consultas. Os outros
// lotes passam direto. Só antes de Run.
func (a *App) AllowQueryTexts(allowed func(it buffer.Item) bool) {
	a.fwd.Allow = func(it buffer.Item) bool {
		return it.Kind != string(payload.KindQueryText) || allowed(it)
	}
}

// SetHeartbeatInterval aplica o intervalo informado no enrollment.
func (a *App) SetHeartbeatInterval(d time.Duration) { a.session.SetHeartbeatInterval(d) }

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
		"agent_id", a.agentID,
		"platform", hostOf(a.cfg.PlatformURL),
		"data_dir", a.cfg.DataDir,
		"buffer_items", st.Items,
		"buffer_bytes", st.Bytes,
		"buffer_max_bytes", a.cfg.Buffer.MaxBytes,
		"buffer_max_age", a.cfg.Buffer.MaxAge.D().String(),
	)
	if a.collectorTasks == 0 {
		a.log.Info("nenhum banco cadastrado (advisor-agent db add); o agente envia heartbeat e o que estiver no buffer")
	} else {
		a.log.Info("coletores ativos", "tasks", a.collectorTasks)
	}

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
