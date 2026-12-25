package hostmetrics

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/collectors/collect"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/scheduler"
)

// Coletores do servidor (prefixo "host." exigido pelo contrato, T-121).
const (
	CollectorCPU        = "host.cpu"
	CollectorMemory     = "host.memory"
	CollectorFilesystem = "host.filesystem"
	CollectorDisk       = "host.disk"
	CollectorNetwork    = "host.network"
	CollectorUptime     = "host.uptime"
)

// Collectors em ordem de envio.
var Collectors = []string{CollectorCPU, CollectorMemory, CollectorFilesystem, CollectorDisk, CollectorNetwork, CollectorUptime}

// Motivos no heartbeat (lastError.code).
const (
	// CodeReadFailed: o coletor não conseguiu ler nada (state error).
	CodeReadFailed = "HOST_READ_FAILED"
	// CodePartial: parte foi lida e parte não (state ok, com o motivo do que faltou).
	CodePartial = "HOST_PARTIAL"
	// CodeNothingToRead: não há o que medir, como num contêiner sem disco próprio (state disabled).
	CodeNothingToRead = "HOST_NOTHING_TO_READ"
)

// TaskName é a tarefa no scheduler.
const TaskName = "host.collect"

// idleInterval: de quanto em quanto tempo a tarefa confere se a config remota ligou a coleta.
const idleInterval = time.Minute

// Sink recebe os lotes (o buffer do agente).
type Sink interface {
	Enqueue(ctx context.Context, it buffer.Item) (int, error)
}

// Options monta o Collector.
type Options struct {
	Sink         Sink
	AgentVersion string
	Log          *slog.Logger
	// Setting devolve a opção da config remota: intervalo e se está ligada.
	Setting func() (time.Duration, bool)

	reader *Reader
	now    func() time.Time
}

// Collector lê o servidor e enfileira o lote, só com a opção ligada na config remota.
type Collector struct {
	o Options

	mu       sync.Mutex
	statuses []payload.CollectorStatus // nil = coleta desligada
	reported string                    // últimas omissões registradas no log
}

// New cria o coletor.
func New(o Options) *Collector {
	if o.reader == nil {
		o.reader = NewReader()
	}
	if o.now == nil {
		o.now = time.Now
	}
	return &Collector{o: o}
}

// Task é a tarefa periódica. Desligada, só confere a opção a cada idleInterval.
func (c *Collector) Task() scheduler.Task {
	return scheduler.Task{Name: TaskName, Interval: idleInterval, Run: c.run, IntervalFn: func() time.Duration {
		if d, on := c.o.Setting(); on {
			return d
		}
		return idleInterval
	}}
}

// HeartbeatStatuses é o estado dos coletores do servidor; vazio com a coleta desligada.
func (c *Collector) HeartbeatStatuses() []payload.CollectorStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.statuses)
}

func (c *Collector) run(ctx context.Context) error {
	if _, on := c.o.Setting(); !on {
		c.o.reader.last = nil // ao religar, a CPU recomeça: não vale a média do tempo desligado
		c.mu.Lock()
		c.statuses, c.reported = nil, ""
		c.mu.Unlock()
		return nil
	}
	at := c.o.now().UTC()
	items, omitted := Items(c.o.reader.Read(ctx), at)
	c.report(items, omitted, at)
	if len(items) == 0 {
		return nil
	}
	b, err := payload.NewHostBatch(c.o.now(), c.o.AgentVersion, items)
	if err != nil {
		return err
	}
	it, err := payload.ToItem(b)
	if err != nil {
		return err
	}
	dropped, err := c.o.Sink.Enqueue(ctx, it)
	if err != nil {
		return err
	}
	if dropped > 0 {
		c.o.Log.Warn("buffer cheio: lotes antigos descartados para caber a coleta nova", "dropped", dropped)
	}
	return nil
}

// report atualiza o estado do heartbeat e registra no log as omissões, só quando mudam.
func (c *Collector) report(items []payload.TelemetryHostItem, omitted []Omission, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	last := map[string]*time.Time{}
	for _, s := range c.statuses {
		last[s.ID] = s.LastSuccessAt
	}
	c.statuses = make([]payload.CollectorStatus, 0, len(Collectors))
	var all []string
	for _, id := range Collectors {
		var reasons []string
		for _, o := range omitted {
			if o.Collector == id {
				reasons = append(reasons, o.What+": "+o.Reason)
			}
		}
		all = append(all, reasons...)
		read := slices.ContainsFunc(items, func(it payload.TelemetryHostItem) bool { return it.Collector == id })
		s := payload.CollectorStatus{ID: id, State: collect.StateOK, LastSuccessAt: last[id]}
		code := ""
		switch {
		case read && len(reasons) > 0:
			code = CodePartial
		case !read && len(reasons) > 0:
			s.State, code = collect.StateError, CodeReadFailed
		case !read:
			s.State, code = collect.StateDisabled, CodeNothingToRead
			reasons = []string{"nada a medir neste servidor"}
		}
		if read {
			s.LastSuccessAt = &at
		}
		if code != "" {
			s.LastError = &payload.AgentError{Code: code, Message: collect.TruncateUTF16(strings.Join(reasons, "; "), collect.MaxErrorMessage)}
		}
		c.statuses = append(c.statuses, s)
	}
	if now := strings.Join(all, "; "); now != c.reported {
		if now != "" {
			c.o.Log.Warn("métricas do servidor omitidas", "motivos", now)
		} else {
			c.o.Log.Info("métricas do servidor: voltou a ler tudo")
		}
		c.reported = now
	}
}

// Items converte uma leitura nas amostras do contrato, um item por coletor. O que não foi lido
// não aparece. Devolve também as omissões da leitura e as causadas pelo teto de séries.
func Items(s Snapshot, at time.Time) ([]payload.TelemetryHostItem, []Omission) {
	omitted := slices.Clone(s.Omitted)
	m := map[string][]payload.TelemetrySample{}
	add := func(collector, name string, v float64, labels map[string]string) {
		m[collector] = append(m[collector], collect.Sample(name, v, labels))
	}
	if s.CPU != nil {
		add(CollectorCPU, "host_cpu_usage_ratio", s.CPU.Used, nil)
		add(CollectorCPU, "host_cpu_iowait_ratio", s.CPU.IOWait, nil)
	}
	if s.Load != nil {
		add(CollectorCPU, "host_load1", s.Load.One, nil)
	}
	if s.CPUs > 0 {
		add(CollectorCPU, "host_cpu_count", float64(s.CPUs), nil)
	}
	if mem := s.Memory; mem != nil {
		add(CollectorMemory, "host_memory_total_bytes", float64(mem.TotalBytes), nil)
		if mem.AvailableBytes != nil {
			add(CollectorMemory, "host_memory_available_bytes", float64(*mem.AvailableBytes), nil)
		}
		add(CollectorMemory, "host_swap_total_bytes", float64(mem.SwapTotalBytes), nil)
		add(CollectorMemory, "host_swap_used_bytes", float64(mem.SwapTotalBytes-mem.SwapFreeBytes), nil)
	}
	if s.UptimeSeconds != nil {
		add(CollectorUptime, "host_uptime_ms", math.Round(*s.UptimeSeconds*1000), nil)
	}

	// Teto de séries: ficam os maiores (espaço, bytes acumulados), que é o que interessa ver.
	fs, o := top(s.Filesystems, CollectorFilesystem, func(f Filesystem) (string, uint64) { return f.Mount.Path, f.Usage.TotalBytes })
	omitted = append(omitted, o...)
	for _, f := range fs {
		l := map[string]string{"mount": f.label}
		add(CollectorFilesystem, "host_filesystem_size_bytes", float64(f.v.Usage.TotalBytes), l)
		add(CollectorFilesystem, "host_filesystem_available_bytes", float64(f.v.Usage.AvailableBytes), l)
	}
	disks, o := top(s.Disks, CollectorDisk, func(d Disk) (string, uint64) { return d.Device, d.ReadBytes + d.WriteBytes })
	omitted = append(omitted, o...)
	for _, d := range disks {
		l := map[string]string{"device": d.label}
		add(CollectorDisk, "host_disk_read_bytes_total", float64(d.v.ReadBytes), l)
		add(CollectorDisk, "host_disk_written_bytes_total", float64(d.v.WriteBytes), l)
		add(CollectorDisk, "host_disk_busy_ms_total", float64(d.v.BusyMs), l)
	}
	nets, o := top(s.Interfaces, CollectorNetwork, func(n NetInterface) (string, uint64) { return n.Name, n.RxBytes + n.TxBytes })
	omitted = append(omitted, o...)
	for _, n := range nets {
		l := map[string]string{"interface": n.label}
		add(CollectorNetwork, "host_network_received_bytes_total", float64(n.v.RxBytes), l)
		add(CollectorNetwork, "host_network_sent_bytes_total", float64(n.v.TxBytes), l)
	}

	var items []payload.TelemetryHostItem
	for _, id := range Collectors {
		if len(m[id]) > 0 {
			items = append(items, payload.TelemetryHostItem{Collector: id, CollectedAt: at, Metrics: m[id]})
		}
	}
	return items, omitted
}

type labeled[T any] struct {
	label string
	size  uint64
	v     T
}

// top devolve no máximo HostSeriesPerMetric elementos, os maiores, em ordem de rótulo. Rótulos
// iguais depois do corte de tamanho viram um só: duas séries com o mesmo nome se misturariam.
func top[T any](all []T, collector string, key func(T) (string, uint64)) ([]labeled[T], []Omission) {
	out := make([]labeled[T], 0, len(all))
	for _, v := range all {
		name, size := key(v)
		out = append(out, labeled[T]{collect.LabelValue(name), size, v})
	}
	slices.SortStableFunc(out, func(a, b labeled[T]) int {
		return cmp.Or(cmp.Compare(b.size, a.size), cmp.Compare(a.label, b.label))
	})
	seen := map[string]bool{}
	out = slices.DeleteFunc(out, func(e labeled[T]) bool {
		dup := seen[e.label]
		seen[e.label] = true
		return dup
	})
	if n := len(all) - min(len(out), collect.HostSeriesPerMetric); n > 0 {
		out = out[:min(len(out), collect.HostSeriesPerMetric)]
		defer sortByLabel(out)
		return out, []Omission{{Collector: collector, What: fmt.Sprintf("%d menores", n), Reason: fmt.Sprintf("acima do teto de %d por servidor", collect.HostSeriesPerMetric)}}
	}
	sortByLabel(out)
	return out, nil
}

func sortByLabel[T any](s []labeled[T]) {
	slices.SortFunc(s, func(a, b labeled[T]) int { return cmp.Compare(a.label, b.label) })
}
