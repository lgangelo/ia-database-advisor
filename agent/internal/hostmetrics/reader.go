package hostmetrics

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// maxProcFile limita a leitura de um arquivo de /proc.
const maxProcFile = 4 << 20

// Filesystem é um sistema de arquivos medido.
type Filesystem struct {
	Mount Mount
	Usage Usage
}

// Omission é algo que não pôde ser lido e o motivo. O resto da coleta segue.
type Omission struct {
	What, Reason string
}

// Snapshot é uma leitura. Campo nil ou lista vazia = não lido; nunca zero no lugar de ausente.
type Snapshot struct {
	CPU           *CPUUsage // nil na primeira leitura: falta com que comparar
	CPUs          int
	Load          *Load
	Memory        *Memory
	UptimeSeconds *float64
	Disks         []Disk
	Interfaces    []NetInterface
	Filesystems   []Filesystem
	Omitted       []Omission
}

// Reader lê o servidor. Guarda a leitura anterior de CPU; não é para uso concorrente (o
// scheduler nunca sobrepõe execuções da mesma tarefa).
type Reader struct {
	proc   string
	prober *prober
	last   *CPUTimes
}

// NewReader lê o /proc da própria máquina.
func NewReader() *Reader { return &Reader{proc: "/proc", prober: newProber(systemStatfs)} }

// Read faz uma leitura. Nunca devolve erro: o que falhar vai para Omitted.
func (r *Reader) Read(ctx context.Context) Snapshot {
	var s Snapshot
	omit := func(what string, err error) {
		s.Omitted = append(s.Omitted, Omission{What: what, Reason: reason(err)})
	}
	load := func(what, name string, parse func([]byte) error) {
		b, err := r.file(name)
		if err == nil {
			err = parse(b)
		}
		if err != nil {
			omit(what, err)
		}
	}

	load("cpu", "stat", func(b []byte) error {
		cur, cpus, err := parseStat(b)
		if err != nil {
			return err
		}
		s.CPUs = cpus
		if r.last != nil {
			if u, ok := usageBetween(*r.last, cur); ok {
				s.CPU = &u
			}
		}
		r.last = &cur
		return nil
	})
	load("carga", "loadavg", func(b []byte) error {
		v, err := parseLoadavg(b)
		if err == nil {
			s.Load = &v
		}
		return err
	})
	load("memória", "meminfo", func(b []byte) error {
		v, err := parseMeminfo(b)
		if err != nil {
			return err
		}
		s.Memory = &v
		if v.AvailableBytes == nil {
			return errors.New("MemAvailable não existe neste kernel")
		}
		return nil
	})
	load("tempo ligado", "uptime", func(b []byte) error {
		v, err := parseUptime(b)
		if err == nil {
			s.UptimeSeconds = &v
		}
		return err
	})
	load("discos", "diskstats", func(b []byte) (err error) {
		s.Disks, err = parseDiskstats(b)
		return err
	})
	load("rede", "net/dev", func(b []byte) (err error) {
		s.Interfaces, err = parseNetDev(b)
		return err
	})
	load("sistemas de arquivos", "self/mountinfo", func(b []byte) error {
		all, err := parseMountinfo(b)
		if err != nil {
			return err
		}
		mounts := selectMounts(all)
		paths := make([]string, len(mounts))
		for i, m := range mounts {
			paths[i] = m.Path
		}
		results := r.prober.probe(ctx, paths)
		for _, m := range mounts {
			res := results[m.Path]
			switch {
			case res.err != nil:
				omit("sistema de arquivos "+m.Path, res.err)
			case res.usage.TotalBytes == 0:
				omit("sistema de arquivos "+m.Path, errors.New("sem tamanho informado"))
			default:
				s.Filesystems = append(s.Filesystems, Filesystem{Mount: m, Usage: res.usage})
			}
		}
		return nil
	})
	return s
}

func (r *Reader) file(name string) ([]byte, error) {
	f, err := os.Open(filepath.Join(r.proc, filepath.FromSlash(name)))
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, maxProcFile+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxProcFile {
		return nil, fmt.Errorf("arquivo maior que %d bytes", maxProcFile)
	}
	return b, nil
}

// reason traduz os erros comuns; os demais seguem como vieram.
func reason(err error) string {
	switch {
	case errors.Is(err, fs.ErrPermission):
		return "sem permissão para o usuário do serviço"
	case errors.Is(err, fs.ErrNotExist):
		return "não existe neste servidor ou está oculto pelo isolamento do serviço"
	case errors.Is(err, syscall.EIO):
		return "erro de E/S"
	}
	return err.Error()
}
