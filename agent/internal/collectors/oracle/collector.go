package oracle

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"advisor/agent/internal/backupjobs"
	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/collectors/querytext"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/scheduler"
)

// Coletores de cada ciclo. O rápido roda no intervalo da instância; o lento (tamanho, tablespaces,
// estatísticas por SQL, backup, banco de reserva e rotinas) nunca abaixo de 5 min.
var (
	FastCollectors = []string{"oracle.sessions", "oracle.locks", "oracle.waits", "oracle.sysstat", "oracle.con_sysstat"}
	SlowCollectors = []string{"oracle.database_size", "oracle.tablespaces", "oracle.statements", "oracle.query_stats", "oracle.backups",
		"oracle.rman", "oracle.standby", "oracle.routines"}
)

// CollectorBackups lê as rotinas de backup por script cadastradas neste servidor (DB-013, T-135).
const CollectorBackups = "oracle.backups"

// CollectorInstance é o coletor que testa a conexão e lê as capacidades (db_up).
const CollectorInstance = "oracle.instance"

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
	InstanceRef string
	Querier     Querier
	Log         *slog.Logger
	Now         func() time.Time // nil = time.Now
	// Backups lê as rotinas de backup deste servidor. nil = coletor desligado.
	Backups func() ([]backupjobs.Reading, error)
	// QueryTexts devolve a autorização em vigor para o texto das consultas (D-25). nil ou "" = não.
	QueryTexts func() string
}

// Collector coleta uma instância Oracle. Seguro para uso concorrente (ciclos rápido e lento).
type Collector struct {
	ref     string
	q       Querier
	scripts map[string]Script
	log     *slog.Logger
	now     func() time.Time
	status  *collect.Tracker
	backups func() ([]backupjobs.Reading, error) // Options.Backups
	texts   *querytext.Sender

	mu        sync.Mutex
	caps      *Capabilities
	sysPrev   *sysTotals
	stmtPrev  map[string]stmtTotals
	queryPrev map[collect.QueryKey]collect.QueryTotals
	retryAt   map[string]time.Time // coletor opcional lento demais: quando tentar de novo
}

// New cria o coletor de uma instância.
func New(o Options) (*Collector, error) {
	if o.InstanceRef == "" || o.Querier == nil || o.Log == nil {
		return nil, errors.New("coletor oracle: instanceRef, querier e log são obrigatórios")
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
	c := &Collector{ref: o.InstanceRef, q: o.Querier, scripts: s, log: o.Log, now: now, backups: o.Backups,
		retryAt: map[string]time.Time{}, status: collect.NewTracker(o.InstanceRef, ids)}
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

// CollectFast testa a instância (db_up) e roda os coletores rápidos.
func (c *Collector) CollectFast(ctx context.Context) []payload.TelemetryItem {
	caps, inst, ok := c.instance(ctx)
	out := []payload.TelemetryItem{inst}
	if !ok {
		return out
	}
	for _, id := range FastCollectors {
		var it *payload.TelemetryItem
		switch id {
		case "oracle.sessions":
			it = c.runScript(ctx, id, caps, func(r []Row) ([]payload.TelemetrySample, error) { return normSessions(r, caps) })
		case "oracle.locks":
			it = c.runScript(ctx, id, caps, func(r []Row) ([]payload.TelemetrySample, error) { return normLocks(r, caps) })
		case "oracle.waits":
			it = c.runScript(ctx, id, caps, normWaits)
		case "oracle.sysstat":
			it = c.runScript(ctx, id, caps, c.sysstat)
		case "oracle.con_sysstat":
			it = c.runScript(ctx, id, caps, normConSysstat)
		}
		if it != nil {
			out = append(out, *it)
		}
	}
	return out
}

// CollectSlow roda tamanho, tablespaces e estatísticas por SQL. Usa as capacidades da última
// coleta rápida; sem elas, detecta de novo.
func (c *Collector) CollectSlow(ctx context.Context) []payload.TelemetryItem {
	caps := c.Capabilities()
	if caps == nil {
		got, err := Detect(ctx, c.q, c.scripts)
		if err != nil {
			c.log.Warn("coleta lenta adiada: instância Oracle indisponível", "instance_ref", c.ref, "err", err)
			return nil
		}
		caps = &got
	}
	if len(caps.Check()) > 0 {
		return nil
	}
	var out []payload.TelemetryItem
	for _, x := range []struct {
		id   string
		norm normalizer
	}{
		{"oracle.database_size", normDatabaseSize},
		{"oracle.tablespaces", normTablespaces},
		{"oracle.statements", c.statements},
		{"oracle.query_stats", c.queryStats},
	} {
		if it := c.runScript(ctx, x.id, *caps, x.norm); it != nil {
			out = append(out, *it)
		}
	}
	if it := c.backupRoutines(); it != nil {
		out = append(out, *it)
	}
	return append(out, c.continuity(ctx, *caps)...)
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
			c.log.Error("instância Oracle não coletada", "instance_ref", c.ref, "code", p.Code, "detail", p.Message)
		}
		c.status.Set(CollectorInstance, StateError, problems[0].Code, problems[0].Message, time.Time{})
		for _, id := range append(append([]string{}, FastCollectors...), SlowCollectors...) {
			c.status.Set(id, StateDisabled, problems[0].Code, problems[0].Message, time.Time{})
		}
		return caps, c.item(CollectorInstance, at, sample("db_up", 1, nil), sample("db_collector_up", 0, nil)), false
	}
	if first {
		c.log.Info("instância Oracle conectada", "instance_ref", c.ref, "version", caps.Version.Raw, "release", ReleaseName(caps.Version),
			"edition", caps.Edition, "cdb", caps.CDB, "container", caps.ConName, "databases", len(caps.Databases))
		for _, w := range caps.Warnings() {
			c.log.Warn("aviso da instância Oracle", "instance_ref", c.ref, "detail", w)
		}
		if m := caps.MissingPermissions(); len(m) > 0 {
			c.log.Warn("permissões faltando para o usuário de monitoramento", "instance_ref", c.ref,
				"grants", GrantStatements(caps.Login, m, caps.CDB))
		}
	}
	c.status.OK(CollectorInstance, c.now().UTC())
	return caps, c.item(CollectorInstance, at, sample("db_up", 1, nil), sample("db_collector_up", 1, nil)), true
}

type normalizer func([]Row) ([]payload.TelemetrySample, error)

// runScript roda o script do coletor. Sem SELECT nas views dele, o coletor fica em erro de
// permissão sem consultar nada; nil = coletor desativado nesta versão.
func (c *Collector) runScript(ctx context.Context, id string, caps Capabilities, norm normalizer) *payload.TelemetryItem {
	sc := c.scripts[id]
	if !sc.Supports(caps.Version.Major, caps.Version.Minor) {
		c.status.Set(id, StateDisabled, CodeUnsupported, fmt.Sprintf("exige Oracle %d ou mais novo", sc.MinMajor), time.Time{})
		return nil
	}
	at := c.now()
	if miss := caps.missingFor(id); len(miss) > 0 {
		c.status.Set(id, StateError, CodePermissionDenied, permissionMessage(caps, miss), time.Time{})
		it := c.item(id, at, sample("db_collector_up", 0, nil))
		return &it
	}
	rows, err := run(ctx, c.q, c.scripts, id)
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

// sysstat guarda os contadores e acrescenta acerto de cache e CPU do intervalo.
func (c *Collector) sysstat(rows []Row) ([]payload.TelemetrySample, error) {
	samples, cur, cpus, err := normSysstat(rows, c.now())
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.sysPrev
	c.sysPrev = &cur
	c.mu.Unlock()
	return append(samples, sysRatios(prev, cur, cpus)...), nil
}

// statements guarda os totais por contêiner e devolve a duração média do intervalo.
func (c *Collector) statements(rows []Row) ([]payload.TelemetrySample, error) {
	cur, err := parseStatements(rows)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.stmtPrev
	c.stmtPrev = cur
	c.mu.Unlock()
	return statementAverages(prev, cur), nil
}

// queryStats guarda a leitura e devolve os deltas das consultas de maior tempo no intervalo (DB-007).
func (c *Collector) queryStats(rows []Row) ([]payload.TelemetrySample, error) {
	cur, err := parseQueryStats(rows)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	prev := c.queryPrev
	c.queryPrev = cur
	c.mu.Unlock()
	return collect.QueryDeltas(prev, cur), nil
}

func (c *Collector) item(id string, at time.Time, samples ...payload.TelemetrySample) payload.TelemetryItem {
	return payload.TelemetryItem{InstanceRef: c.ref, Collector: id, CollectedAt: at.UTC().Truncate(time.Millisecond), Metrics: samples}
}

func (c *Collector) fail(id string, err error) {
	code, msg := Classify(err)
	c.status.Set(id, StateError, code, msg, time.Time{})
	c.log.Warn("coleta Oracle falhou", "instance_ref", c.ref, "collector", id, "code", code, "err", RedactSQL(err.Error()))
}

// Sink recebe os lotes prontos (buffer.Store implementa).
type Sink interface {
	Enqueue(ctx context.Context, it buffer.Item) (dropped int, err error)
}

// MinSlowInterval é o piso do ciclo lento.
const MinSlowInterval = 5 * time.Minute

// Tasks devolve as tarefas do scheduler desta instância.
func (c *Collector) Tasks(sink Sink, agentVersion string, interval time.Duration, current func() time.Duration) []scheduler.Task {
	slow := max(interval, MinSlowInterval)
	fast := scheduler.Task{Name: "oracle.fast/" + c.ref, Interval: interval, IntervalFn: current}
	fast.Run = func(ctx context.Context) error { return c.emit(ctx, sink, agentVersion, c.CollectFast(ctx)) }
	slowTask := scheduler.Task{Name: "oracle.slow/" + c.ref, Interval: slow, IntervalFn: collect.SlowInterval(current, MinSlowInterval)}
	slowTask.Run = func(ctx context.Context) error {
		items := c.CollectSlow(ctx)
		if err := c.emit(ctx, sink, agentVersion, items); err != nil {
			return err
		}
		c.texts.Send(ctx, sink, agentVersion, items)
		return nil
	}
	return []scheduler.Task{fast, slowTask}
}

func (c *Collector) emit(ctx context.Context, sink Sink, agentVersion string, items []payload.TelemetryItem) error {
	if len(items) == 0 {
		return nil
	}
	batch, err := payload.NewTelemetryBatch(c.now(), agentVersion, items)
	if err != nil {
		return err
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

// permissionMessage traz o GRANT exato de cada view que falta (a tela do app mostra a mensagem como
// veio); o contrato limita a 500 caracteres, então o texto corta no último GRANT inteiro.
func permissionMessage(caps Capabilities, views []string) string {
	return grantsMessage("faltam permissões; rode como SYSDBA", caps, views)
}

func grantsMessage(msg string, caps Capabilities, views []string) string {
	login := caps.Login
	if login == "" {
		login = "<usuário de monitoramento>"
	}
	var perms []Permission
	for _, v := range views {
		perms = append(perms, Permission{View: strings.TrimPrefix(v, "SYS.")})
	}
	if caps.CDB {
		msg += " no CDB$ROOT"
	}
	msg += ":"
	for _, g := range GrantStatements(login, perms, caps.CDB) {
		if len(msg)+1+len(g) > collect.MaxErrorMessage-2 {
			return msg + " …"
		}
		msg += " " + g
	}
	return msg
}
