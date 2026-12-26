package postgresql

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"advisor/agent/internal/backupjobs"
	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/querytext"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/scheduler"
)

// Coletores de cada ciclo. O rápido roda no intervalo da instância; o lento (tamanho dos bancos e
// pg_stat_statements) nunca abaixo de 5 min.
var (
	FastCollectors = []string{"postgresql.sessions", "postgresql.locks", "postgresql.stat_database", "postgresql.waits"}
	SlowCollectors = []string{"postgresql.database_size", "postgresql.statements", "postgresql.query_stats", "postgresql.table_stats", "postgresql.table_scans", "postgresql.backups"}
)

// CollectorBackups lê as rotinas de backup por script cadastradas neste servidor (DB-013, T-135).
const CollectorBackups = "postgresql.backups"

// CollectorInstance é o coletor que testa a conexão e lê as capacidades (db_up).
const CollectorInstance = "postgresql.instance"

// Estados de um coletor (collectorStateSchema do heartbeat).
const (
	StateStarting = collect.StateStarting
	StateOK       = collect.StateOK
	StateError    = collect.StateError
	StateDisabled = collect.StateDisabled
)

// Status é o estado de um coletor para o heartbeat.
type Status = collect.Status

// Options configura um Collector.
type Options struct {
	InstanceRef string // UUID da instância registrada na plataforma
	Querier     Querier
	Log         *slog.Logger
	Now         func() time.Time // nil = time.Now
	// Backups lê as rotinas de backup deste servidor. nil = coletor desligado.
	Backups func() ([]backupjobs.Reading, error)
	// Blocking diz, a cada ciclo, se a plataforma pediu quem causa o bloqueio (T-123). nil = não.
	Blocking func() bool
	// QueryTexts devolve a autorização em vigor para o texto das consultas (D-25). nil ou "" = não.
	QueryTexts func() string
}

// Collector coleta uma instância PostgreSQL. Seguro para uso concorrente (ciclos rápido e lento).
type Collector struct {
	ref     string
	q       Querier
	scripts map[string]Script
	log     *slog.Logger
	now     func() time.Time
	status  *collect.Tracker
	backups func() ([]backupjobs.Reading, error) // Options.Backups

	blocking func() bool // Options.Blocking
	texts    *querytext.Sender

	mu        sync.Mutex
	caps      *Capabilities
	cachePrev *cacheTotals
	stmtPrev  map[string]stmtTotals
	queryPrev map[collect.QueryKey]collect.QueryTotals
	waitAcc   waitState
}

// New cria o coletor de uma instância.
func New(o Options) (*Collector, error) {
	if o.InstanceRef == "" || o.Querier == nil || o.Log == nil {
		return nil, errors.New("coletor postgresql: instanceRef, querier e log são obrigatórios")
	}
	s, err := LoadScripts()
	if err != nil {
		return nil, err
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	ids := append(append([]string{CollectorInstance}, FastCollectors...), SlowCollectors...)
	c := &Collector{ref: o.InstanceRef, q: o.Querier, scripts: s, log: o.Log, now: now, backups: o.Backups, blocking: o.Blocking,
		status: collect.NewTracker(o.InstanceRef, ids)}
	c.texts = c.queryTextSender(o.QueryTexts)
	return c, nil
}

// InstanceRef devolve a instância coletada.
func (c *Collector) InstanceRef() string { return c.ref }

// Capabilities devolve as últimas capacidades lidas (nil antes da primeira coleta).
func (c *Collector) Capabilities() *Capabilities {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.caps == nil {
		return nil
	}
	cp := *c.caps
	return &cp
}

// Statuses devolve o estado de cada coletor, em ordem de nome.
func (c *Collector) Statuses() []Status { return c.status.All() }

// HeartbeatStatuses converte Statuses para o formato do heartbeat (contrato v1).
func (c *Collector) HeartbeatStatuses() []payload.CollectorStatus {
	return collect.ToHeartbeat(c.status.All())
}

// CollectFast testa a instância (db_up) e roda os coletores rápidos. Com a instância fora, só o
// item de postgresql.instance volta (db_up = 0).
func (c *Collector) CollectFast(ctx context.Context) []payload.TelemetryItem {
	caps, inst, ok := c.instance(ctx)
	out := []payload.TelemetryItem{inst}
	if !ok {
		return out
	}
	for _, id := range FastCollectors {
		var it *payload.TelemetryItem
		switch id {
		case "postgresql.sessions":
			it = c.runScript(ctx, id, caps, nil, normSessions)
		case "postgresql.locks":
			it = c.runScript(ctx, id, caps, nil, normLocks)
		case "postgresql.stat_database":
			it = c.runScript(ctx, id, caps, nil, c.statDatabase)
		case "postgresql.waits":
			it = c.runScript(ctx, id, caps, nil, c.waits)
		}
		if it != nil {
			out = append(out, *it)
		}
	}
	return out
}

// CollectSlow roda tamanho dos bancos e pg_stat_statements. Usa as capacidades da última coleta
// rápida; sem elas, detecta de novo.
func (c *Collector) CollectSlow(ctx context.Context) []payload.TelemetryItem {
	caps := c.Capabilities()
	if caps == nil {
		got, err := Detect(ctx, c.q, c.scripts)
		if err != nil {
			c.log.Warn("coleta lenta adiada: instância PostgreSQL indisponível", "instance_ref", c.ref, "err", err)
			return nil
		}
		caps = &got
	}
	if len(caps.Check()) > 0 {
		return nil
	}
	var out []payload.TelemetryItem
	if it := c.runScript(ctx, "postgresql.database_size", *caps, nil, normDatabaseSize); it != nil {
		out = append(out, *it)
	}
	if it := c.statements(ctx, *caps); it != nil {
		out = append(out, *it)
	}
	if it := c.queryStats(ctx, *caps); it != nil {
		out = append(out, *it)
	}
	if it := c.runScript(ctx, "postgresql.table_stats", *caps, nil, normTableStats); it != nil {
		out = append(out, *it)
	}
	if it := c.runScript(ctx, "postgresql.table_scans", *caps, nil, normTableScans); it != nil {
		out = append(out, *it)
	}
	if it := c.backupRoutines(); it != nil {
		out = append(out, *it)
	}
	return out
}

// backupRoutines envia a situação das rotinas de backup. Sem nenhuma cadastrada, o coletor fica
// desligado com o motivo: cobertura parcial, não falha.
func (c *Collector) backupRoutines() *payload.TelemetryItem {
	at := c.now()
	var rs []backupjobs.Reading
	if c.backups != nil {
		var err error
		if rs, err = c.backups(); err != nil {
			c.status.Set(CollectorBackups, StateError, collect.CodeBackupUnreadable, err.Error(), time.Time{})
			c.log.Warn("rotinas de backup ilegíveis", "instance_ref", c.ref, "err", err)
			it := c.item(CollectorBackups, at, sample("db_collector_up", 0, nil))
			return &it
		}
	}
	samples := backupjobs.Samples(rs, c.ref, at)
	if len(samples) == 0 {
		c.status.Set(CollectorBackups, StateDisabled, collect.CodeBackupNotConfigured, collect.MsgBackupNotConfigured, time.Time{})
		return nil
	}
	c.status.OK(CollectorBackups, at.UTC())
	it := c.item(CollectorBackups, at, append(samples, sample("db_collector_up", 1, nil))...)
	return &it
}

func (c *Collector) instance(ctx context.Context) (Capabilities, payload.TelemetryItem, bool) {
	at := c.now()
	caps, err := Detect(ctx, c.q, c.scripts)
	if err != nil {
		c.fail(CollectorInstance, err)
		c.mu.Lock()
		c.caps = nil
		c.mu.Unlock()
		return caps, c.item(CollectorInstance, at, sample("db_up", 0, nil), sample("db_collector_up", 0, nil)), false
	}
	c.mu.Lock()
	first := c.caps == nil
	c.caps = &caps
	c.mu.Unlock()
	if problems := caps.Check(); len(problems) > 0 {
		for _, p := range problems {
			c.log.Error("instância PostgreSQL não suportada; coleta desativada", "instance_ref", c.ref, "code", p.Code, "detail", p.Message)
		}
		c.status.Set(CollectorInstance, StateError, problems[0].Code, problems[0].Message, time.Time{})
		for _, id := range append(append([]string{}, FastCollectors...), SlowCollectors...) {
			c.status.Set(id, StateDisabled, CodeUnsupported, problems[0].Message, time.Time{})
		}
		return caps, c.item(CollectorInstance, at, sample("db_up", 1, nil), sample("db_collector_up", 0, nil)), false
	}
	if first {
		c.log.Info("instância PostgreSQL conectada", "instance_ref", c.ref, "version", caps.Version.Raw,
			"databases", len(caps.Databases), "pg_stat_statements", caps.PgssSchema != "", "replica", caps.InRecovery)
		for _, w := range caps.Warnings() {
			c.log.Warn("aviso da instância PostgreSQL", "instance_ref", c.ref, "detail", w)
		}
		if m := caps.MissingPermissions(); len(m) > 0 {
			c.log.Warn("permissões faltando para o login de monitoramento", "instance_ref", c.ref,
				"grants", GrantStatements(caps.Login, m))
		}
	}
	c.status.OK(CollectorInstance, c.now().UTC())
	return caps, c.item(CollectorInstance, at, sample("db_up", 1, nil), sample("db_collector_up", 1, nil)), true
}

type normalizer func([]Row) ([]payload.TelemetrySample, error)

// runScript roda um script. nil = coletor desativado nesta versão.
func (c *Collector) runScript(ctx context.Context, id string, caps Capabilities, vars map[string]string, norm normalizer) *payload.TelemetryItem {
	sc := c.scripts[id]
	if !sc.Supports(caps.Version.Major, caps.Version.Minor) {
		c.status.Set(id, StateDisabled, CodeUnsupported, fmt.Sprintf("exige PostgreSQL %d ou mais novo", sc.MinMajor), time.Time{})
		return nil
	}
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, id, vars)
	var samples []payload.TelemetrySample
	if err == nil {
		samples, err = norm(rows)
	}
	if err != nil {
		c.fail(id, err)
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.status.OK(id, c.now().UTC())
	it := c.item(id, at, append(samples, sample("db_collector_up", 1, nil))...)
	return &it
}

// statDatabase normaliza stat_database.sql e acrescenta o cache hit ratio do intervalo.
func (c *Collector) statDatabase(rows []Row) ([]payload.TelemetrySample, error) {
	samples, cur, err := normStatDatabase(rows)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.cachePrev
	c.cachePrev = &cur
	c.mu.Unlock()
	if r, ok := cacheHitRatio(prev, cur); ok {
		samples = append(samples, sample("db_cache_hit_ratio", r, nil))
	}
	return samples, nil
}

// statements lê o pg_stat_statements, se o cliente o instalou (o agente nunca instala).
func (c *Collector) statements(ctx context.Context, caps Capabilities) *payload.TelemetryItem {
	const id = "postgresql.statements"
	if caps.PgssSchema == "" {
		c.mu.Lock()
		c.stmtPrev = nil
		c.mu.Unlock()
		c.status.Set(id, StateDisabled, CodeExtensionMissing, "pg_stat_statements não está instalado no banco da conexão (o agente não instala)", time.Time{})
		return nil
	}
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, id, map[string]string{pgssPlaceholder: QuoteIdent(caps.PgssSchema)})
	var cur map[string]stmtTotals
	if err == nil {
		cur, err = parseStatements(rows)
	}
	if err != nil {
		if SQLState(err) == "55000" { // extensão criada, mas fora do shared_preload_libraries
			c.status.Set(id, StateDisabled, CodeUnsupported,
				"pg_stat_statements instalado, mas não carregado (falta em shared_preload_libraries)", time.Time{})
			return nil
		}
		c.fail(id, err)
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.mu.Lock()
	prev := c.stmtPrev
	c.stmtPrev = cur
	c.mu.Unlock()
	c.status.OK(id, c.now().UTC())
	it := c.item(id, at, append(statementAverages(prev, cur), sample("db_collector_up", 1, nil))...)
	return &it
}

// queryStats lê os acumulados por consulta do pg_stat_statements (DB-007) e envia os deltas das
// consultas de maior tempo no intervalo. Mesmas condições de statements.
func (c *Collector) queryStats(ctx context.Context, caps Capabilities) *payload.TelemetryItem {
	const id = "postgresql.query_stats"
	if caps.PgssSchema == "" {
		c.mu.Lock()
		c.queryPrev = nil
		c.mu.Unlock()
		c.status.Set(id, StateDisabled, CodeExtensionMissing, "pg_stat_statements não está instalado no banco da conexão (o agente não instala)", time.Time{})
		return nil
	}
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, id, map[string]string{pgssPlaceholder: QuoteIdent(caps.PgssSchema)})
	var cur map[collect.QueryKey]collect.QueryTotals
	if err == nil {
		cur, err = parseQueryStats(rows)
	}
	if err != nil {
		if SQLState(err) == "55000" {
			c.status.Set(id, StateDisabled, CodeUnsupported,
				"pg_stat_statements instalado, mas não carregado (falta em shared_preload_libraries)", time.Time{})
			return nil
		}
		c.fail(id, err)
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.mu.Lock()
	prev := c.queryPrev
	c.queryPrev = cur
	c.mu.Unlock()
	c.status.OK(id, c.now().UTC())
	it := c.item(id, at, append(collect.QueryDeltas(prev, cur), sample("db_collector_up", 1, nil))...)
	return &it
}

func (c *Collector) item(id string, at time.Time, samples ...payload.TelemetrySample) payload.TelemetryItem {
	return payload.TelemetryItem{InstanceRef: c.ref, Collector: id, CollectedAt: at.UTC().Truncate(time.Millisecond), Metrics: samples}
}

func (c *Collector) fail(id string, err error) {
	code, msg := Classify(err)
	c.status.Set(id, StateError, code, msg, time.Time{})
	c.log.Warn("coleta PostgreSQL falhou", "instance_ref", c.ref, "collector", id, "code", code, "err", RedactSQL(err.Error()))
}

// Sink recebe os lotes prontos (buffer.Store implementa).
type Sink interface {
	Enqueue(ctx context.Context, it buffer.Item) (dropped int, err error)
}

// MinSlowInterval é o piso do ciclo lento.
const MinSlowInterval = 5 * time.Minute

// Tasks devolve as tarefas do scheduler desta instância: o ciclo rápido no intervalo pedido e o
// lento em max(intervalo, 5 min). Cada execução vira um lote de telemetria no buffer.
func (c *Collector) Tasks(sink Sink, agentVersion string, interval time.Duration, current func() time.Duration) []scheduler.Task {
	slow := max(interval, MinSlowInterval)
	fast := scheduler.Task{Name: "postgresql.fast/" + c.ref, Interval: interval, IntervalFn: current}
	fast.Run = func(ctx context.Context) error {
		items := c.CollectFast(ctx)
		return c.emit(ctx, sink, agentVersion, items, c.blockingSnapshot(ctx, items))
	}
	slowTask := scheduler.Task{Name: "postgresql.slow/" + c.ref, Interval: slow, IntervalFn: collect.SlowInterval(current, MinSlowInterval)}
	slowTask.Run = func(ctx context.Context) error {
		items := c.CollectSlow(ctx)
		if err := c.emit(ctx, sink, agentVersion, items, nil); err != nil {
			return err
		}
		c.texts.Send(ctx, sink, agentVersion, items)
		return nil
	}
	return []scheduler.Task{fast, slowTask}
}

func (c *Collector) emit(ctx context.Context, sink Sink, agentVersion string, items []payload.TelemetryItem, blocking *payload.BlockingSnapshot) error {
	if len(items) == 0 {
		return nil
	}
	batch, err := payload.NewTelemetryBatch(c.now(), agentVersion, items)
	if err != nil {
		return err
	}
	if blocking != nil {
		batch.Blocking = []payload.BlockingSnapshot{*blocking}
	}
	it, err := payload.ToItem(batch)
	if err != nil {
		return err
	}
	dropped, err := sink.Enqueue(ctx, it)
	if err != nil {
		return err
	}
	if dropped > 0 {
		c.log.Warn("buffer cheio: lotes antigos descartados para caber a coleta nova", "dropped", dropped)
	}
	return nil
}
