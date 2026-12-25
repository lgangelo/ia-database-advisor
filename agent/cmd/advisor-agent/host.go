package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"strconv"
	"time"

	"advisor/agent/internal/app"
	"advisor/agent/internal/hostmetrics"
)

// registerHostCollector liga a coleta do servidor (E09-25). Falha aqui não afeta os bancos.
func registerHostCollector(a *app.App, log *slog.Logger, version string) {
	if !hostmetrics.Supported {
		return
	}
	c := hostmetrics.New(hostmetrics.Options{Sink: a.Store(), AgentVersion: version, Log: log, Setting: a.Session().HostMetrics})
	if err := a.AddHostTask(c.Task()); err != nil {
		log.Error("métricas do servidor desligadas", "err", err)
		return
	}
	a.Session().SetHostStatus(c.HeartbeatStatuses)
}

// hostSampleGap: intervalo entre as duas leituras de "advisor-agent host" (uso de CPU).
const hostSampleGap = time.Second

// runHost mostra o que a coleta do servidor mediria, sem enviar nada e sem depender da config
// remota. Uma métrica por linha; o que não pôde ser lido sai como comentário, com o motivo.
func runHost(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("advisor-agent host", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(stderr, "advisor-agent host não recebe argumentos")
		return 2
	}
	if !hostmetrics.Supported {
		fmt.Fprintln(stderr, "métricas do servidor: por enquanto só no Linux")
		return 1
	}
	r := hostmetrics.NewReader()
	ctx := context.Background()
	r.Read(ctx)
	time.Sleep(hostSampleGap)
	items, omitted := hostmetrics.Items(r.Read(ctx), time.Now())
	for _, it := range items {
		for _, s := range it.Metrics {
			label := ""
			for k, v := range s.Labels { // no máximo um rótulo
				label = "{" + k + "=" + strconv.Quote(v) + "}"
			}
			fmt.Fprintf(stdout, "%s%s %s\n", s.Name, label, strconv.FormatFloat(s.Value, 'f', -1, 64))
		}
	}
	for _, o := range omitted {
		fmt.Fprintf(stdout, "# omitido em %s: %s: %s\n", o.Collector, o.What, o.Reason)
	}
	if len(items) == 0 {
		return 1
	}
	return 0
}
