package sqlserver

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/querytext"
	"advisor/agent/internal/payload"
)

// Coletores de cada ciclo. O rápido roda no intervalo da instância; o lento (tamanho e Query
// Store, que mudam devagar e custam mais) no mesmo intervalo, mas nunca abaixo de 5 min.
var (
	FastCollectors = []string{"sqlserver.sessions", "sqlserver.waits", "sqlserver.locks", "sqlserver.deadlocks", "sqlserver.performance", "sqlserver.system", "sqlserver.transaction_log"}
	SlowCollectors = []string{"sqlserver.database_size", "sqlserver.query_store", "sqlserver.query_stats", "sqlserver.missing_indexes", "sqlserver.backups", "sqlserver.volumes"}
)

// CollectorInstance é o coletor que testa a conexão e lê as capacidades (db_up).
const CollectorInstance = "sqlserver.instance"

// Estados de um coletor (collectorStateSchema do heartbeat).
const (
	StateStarting = collect.StateStarting
	StateOK       = collect.StateOK
	StateError    = collect.StateError
	StateDisabled = collect.StateDisabled
)

// Status é o estado de um coletor para o heartbeat (collectors[] de /agent/v1/heartbeat).
type Status = collect.Status

// Options configura um Collector.
type Options struct {
	InstanceRef string // UUID da instância registrada na plataforma
	Querier     Querier
	Log         *slog.Logger
	Now         func() time.Time // nil = time.Now
	// Blocking diz, a cada ciclo, se a plataforma pediu quem causa o bloqueio (T-123). nil = não.
	Blocking func() bool
	// QueryTexts devolve a autorização em vigor para o texto das consultas (D-25). nil ou "" = não.
	QueryTexts func() string
}

// Collector coleta uma instância SQL Server. Seguro para uso concorrente (o ciclo rápido e o
// lento rodam em tarefas separadas do scheduler).
type Collector struct {
	ref     string
	q       Querier
	scripts map[string]Script
	log     *slog.Logger
	now     func() time.Time

	blocking func() bool // Options.Blocking
	texts    *querytext.Sender

	mu           sync.Mutex
	caps         *Capabilities
	qsPrev       map[string]map[int64]qsTotals
	queryPrev    map[collect.QueryKey]collect.QueryTotals
	lastDeadlock time.Time
	cpuPrev      cpuTotals
	healthWarned bool
	status       *collect.Tracker
}

// New cria o coletor de uma instância.
func New(o Options) (*Collector, error) {
	if o.InstanceRef == "" || o.Querier == nil || o.Log == nil {
		return nil, errors.New("coletor sqlserver: instanceRef, querier e log são obrigatórios")
	}
	s, err := LoadScripts()
	if err != nil {
		return nil, err
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	c := &Collector{ref: o.InstanceRef, q: o.Querier, scripts: s, log: o.Log, now: now, blocking: o.Blocking}
	c.texts = c.queryTextSender(o.QueryTexts)
	c.qsPrev = map[string]map[int64]qsTotals{}
	c.status = collect.NewTracker(o.InstanceRef, append(append([]string{CollectorInstance}, FastCollectors...), SlowCollectors...))
	c.markPermissionGaps()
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

// CollectFast testa a instância (db_up) e roda os coletores rápidos. Se a instância não
// responder, só o item de sqlserver.instance é devolvido (db_up = 0): a indisponibilidade é
// um diagnóstico só (DB-001), não uma falha de cada coletor.
func (c *Collector) CollectFast(ctx context.Context) []payload.TelemetryItem {
	caps, inst, ok := c.instance(ctx)
	out := []payload.TelemetryItem{inst}
	if !ok {
		return out
	}
	for _, id := range FastCollectors {
		var it *payload.TelemetryItem
		switch id {
		case "sqlserver.sessions":
			it = c.runInstanceScript(ctx, id, caps, normSessions)
		case "sqlserver.waits":
			it = c.runInstanceScript(ctx, id, caps, normWaits)
		case "sqlserver.locks":
			it = c.runInstanceScript(ctx, id, caps, normLocks)
		case "sqlserver.deadlocks":
			it = c.runInstanceScript(ctx, id, caps, c.deadlocks)
		case "sqlserver.performance":
			it = c.runInstanceScript(ctx, id, caps, normPerformance)
		case "sqlserver.system":
			it = c.runInstanceScript(ctx, id, caps, c.system)
		case "sqlserver.transaction_log":
			it = c.runInstanceScript(ctx, id, caps, normTransactionLog)
		}
		if it != nil {
			out = append(out, *it)
		}
	}
	return out
}

// CollectSlow roda tamanho dos bancos e Query Store. Usa as capacidades da última coleta
// rápida; sem elas (ou com a instância fora), detecta de novo.
func (c *Collector) CollectSlow(ctx context.Context) []payload.TelemetryItem {
	caps := c.Capabilities()
	if caps == nil {
		got, err := Detect(ctx, c.q, c.scripts)
		if err != nil {
			c.log.Warn("coleta lenta adiada: instância SQL Server indisponível", "instance_ref", c.ref, "err", err)
			return nil
		}
		if len(got.Check()) > 0 {
			return nil
		}
		caps = &got
	} else if len(caps.Check()) > 0 {
		return nil
	}
	var out []payload.TelemetryItem
	if it := c.runInstanceScript(ctx, "sqlserver.database_size", *caps, normDatabaseSize); it != nil {
		out = append(out, *it)
	}
	if it := c.queryStore(ctx, *caps); it != nil {
		out = append(out, *it)
	}
	if it := c.runInstanceScript(ctx, "sqlserver.query_stats", *caps, c.queryStats); it != nil {
		out = append(out, *it)
	}
	if it := c.runInstanceScript(ctx, "sqlserver.missing_indexes", *caps, normMissingIndexes); it != nil {
		out = append(out, *it)
	}
	if it := c.backups(ctx, *caps); it != nil {
		out = append(out, *it)
	}
	if it := c.runInstanceScript(ctx, "sqlserver.volumes", *caps, normVolumes); it != nil {
		out = append(out, *it)
	}
	return out
}

// instance detecta capacidades e monta o item de sqlserver.instance.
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
			c.log.Error("instância SQL Server não suportada; coleta desativada", "instance_ref", c.ref, "code", p.Code, "detail", p.Message)
		}
		c.setState(CollectorInstance, StateError, problems[0].Code, problems[0].Message)
		for _, id := range append(append([]string{}, FastCollectors...), SlowCollectors...) {
			c.setState(id, StateDisabled, CodeUnsupported, problems[0].Message)
		}
		return caps, c.item(CollectorInstance, at, sample("db_up", 1, nil), sample("db_collector_up", 0, nil)), false
	}
	if first {
		attrs := []any{"instance_ref", c.ref, "version", caps.Version.Raw, "product", ProductName(caps.Version.Major),
			"edition", caps.Edition, "databases", len(caps.OnlineDatabases()), "query_store_databases", len(caps.QueryStoreDatabases())}
		c.log.Info("instância SQL Server conectada", attrs...)
		for _, w := range caps.Warnings() {
			c.log.Warn("aviso da instância SQL Server", "instance_ref", c.ref, "detail", w)
		}
		if m := caps.MissingPermissions(); len(m) > 0 {
			c.log.Warn("permissões faltando para o login de monitoramento", "instance_ref", c.ref,
				"grants", GrantStatements(caps.Login, m))
		}
	}
	c.ok(CollectorInstance)
	samples := append([]payload.TelemetrySample{sample("db_up", 1, nil), sample("db_collector_up", 1, nil)}, databaseStates(caps.Databases)...)
	return caps, c.item(CollectorInstance, at, samples...), true
}

type normalizer func([]Row) ([]payload.TelemetrySample, error)

// runInstanceScript roda um script de escopo instância. nil = coletor desativado nesta versão.
func (c *Collector) runInstanceScript(ctx context.Context, id string, caps Capabilities, norm normalizer) *payload.TelemetryItem {
	sc := c.scripts[id]
	if !sc.Supports(caps.Version.Major, caps.Version.Minor) {
		c.setState(id, StateDisabled, CodeUnsupported, fmt.Sprintf("exige versão %d.%d ou mais nova", sc.MinMajor, sc.MinMinor))
		return nil
	}
	at := c.now()
	rows, err := run(ctx, c.q, c.scripts, id, "")
	var samples []payload.TelemetrySample
	if err == nil {
		samples, err = norm(rows)
	}
	if err != nil {
		c.fail(id, err)
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	c.ok(id)
	it := c.item(id, at, append(samples, sample("db_collector_up", 1, nil))...)
	return &it
}

// deadlocks normaliza deadlocks.sql e registra no log os relatórios novos do system_health.
func (c *Collector) deadlocks(rows []Row) ([]payload.TelemetrySample, error) {
	samples, info, err := normDeadlocks(rows)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.lastDeadlock
	c.lastDeadlock = info.Last
	warn := !info.SystemHealthRunning && !c.healthWarned
	if warn {
		c.healthWarned = true
	} else if info.SystemHealthRunning {
		c.healthWarned = false
	}
	c.mu.Unlock()
	if warn {
		c.log.Warn("sessão system_health parada: o contador de deadlocks continua, mas sem os relatórios", "instance_ref", c.ref)
	}
	if !prev.IsZero() && info.Last.After(prev) {
		c.log.Warn("deadlock registrado pela sessão system_health", "instance_ref", c.ref,
			"last_deadlock_utc", info.Last.Format(time.RFC3339), "reports_in_ring_buffer", info.Reports)
	}
	return samples, nil
}

// queryStore lê o Query Store de cada banco em que o cliente o ligou.
func (c *Collector) queryStore(ctx context.Context, caps Capabilities) *payload.TelemetryItem {
	const id = "sqlserver.query_store"
	sc := c.scripts[id]
	if !sc.Supports(caps.Version.Major, caps.Version.Minor) {
		c.setState(id, StateDisabled, CodeUnsupported, "versão sem Query Store")
		return nil
	}
	dbs := caps.QueryStoreDatabases()
	if len(dbs) == 0 {
		c.mu.Lock()
		c.qsPrev = map[string]map[int64]qsTotals{}
		c.mu.Unlock()
		c.setState(id, StateDisabled, CodeQueryStoreOff, "Query Store não está ligado em nenhum banco acessível (o agente não o liga)")
		return nil
	}
	at := c.now()
	var samples []payload.TelemetrySample
	var firstErr error
	seen := map[string]bool{}
	for _, db := range dbs {
		seen[db.Name] = true
		rows, err := run(ctx, c.q, c.scripts, id, db.Name)
		var cur map[int64]qsTotals
		if err == nil {
			cur, err = parseQueryStore(rows)
		}
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		c.mu.Lock()
		prev, had := c.qsPrev[db.Name]
		c.qsPrev[db.Name] = cur
		c.mu.Unlock()
		if !had {
			prev = nil
		}
		if avg, ok := queryStoreAverage(prev, cur); ok {
			samples = append(samples, sample("db_query_duration_ms", avg, map[string]string{"database": labelValue(db.Name)}))
		}
	}
	c.mu.Lock()
	for name := range c.qsPrev {
		if !seen[name] {
			delete(c.qsPrev, name)
		}
	}
	c.mu.Unlock()
	up := 1.0
	if firstErr != nil {
		up = 0
		c.fail(id, firstErr)
	} else {
		c.ok(id)
	}
	it := c.item(id, at, append(samples, sample("db_collector_up", up, nil))...)
	return &it
}

func (c *Collector) item(id string, at time.Time, samples ...payload.TelemetrySample) payload.TelemetryItem {
	return payload.TelemetryItem{InstanceRef: c.ref, Collector: id, CollectedAt: at.UTC().Truncate(time.Millisecond), Metrics: samples}
}

func (c *Collector) ok(id string) { c.status.OK(id, c.now().UTC()) }

func (c *Collector) fail(id string, err error) {
	code, msg := Classify(err)
	c.setState(id, StateError, code, msg)
	c.log.Warn("coleta SQL Server falhou", "instance_ref", c.ref, "collector", id, "code", code, "err", err)
}

func (c *Collector) setState(id, state, code, msg string) {
	c.status.Set(id, state, code, msg, time.Time{})
}
