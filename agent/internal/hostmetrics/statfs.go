package hostmetrics

import (
	"context"
	"errors"
	"sync"
	"time"
)

// Usage é o espaço de um sistema de arquivos. AvailableBytes é o que um usuário comum ainda pode
// gravar; FreeBytes inclui a reserva do root.
type Usage struct {
	TotalBytes, FreeBytes, AvailableBytes uint64
	// Inodes zerado = o sistema de arquivos não tem limite de inodes (btrfs, vfat).
	Inodes, InodesFree uint64
}

const (
	// statfsTimeout: prazo de cada montagem.
	statfsTimeout = 2 * time.Second
	// maxStatfs: máximo de statfs ao mesmo tempo, contando os presos.
	maxStatfs = 16
)

var (
	errStatfsTimeout = errors.New("não respondeu no prazo")
	errStatfsStuck   = errors.New("ainda sem resposta de uma coleta anterior")
	errStatfsFull    = errors.New("não consultada: montagens demais sem resposta")
)

// prober mede montagens sem deixar uma travada (NFS com servidor fora) prender a coleta. O statfs
// não pode ser cancelado: a goroutine que não voltou continua esperando, e enquanto ela existir a
// mesma montagem não é consultada de novo. Assim há no máximo uma por montagem e maxStatfs ao
// todo, por mais coletas que passem.
type prober struct {
	statfs  func(path string) (Usage, error)
	timeout time.Duration
	limit   int

	mu       sync.Mutex
	inflight map[string]bool
}

func newProber(statfs func(string) (Usage, error)) *prober {
	return &prober{statfs: statfs, timeout: statfsTimeout, limit: maxStatfs, inflight: map[string]bool{}}
}

type probeResult struct {
	usage Usage
	err   error
}

// probe mede os caminhos em grupos de até limit, cada grupo com o prazo de uma montagem.
func (p *prober) probe(ctx context.Context, paths []string) map[string]probeResult {
	out := make(map[string]probeResult, len(paths))
	for len(paths) > 0 {
		started := map[string]chan probeResult{}
		rest := paths[:0:0]
		for _, path := range paths {
			ch, err := p.start(path)
			switch {
			case errors.Is(err, errStatfsFull) && len(started) > 0:
				rest = append(rest, path) // cabe no próximo grupo, se este responder
			case err != nil:
				out[path] = probeResult{err: err}
			default:
				started[path] = ch
			}
		}
		p.wait(ctx, started, out)
		paths = rest
	}
	return out
}

func (p *prober) wait(ctx context.Context, started map[string]chan probeResult, out map[string]probeResult) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	for path, ch := range started {
		select {
		case r := <-ch:
			out[path] = r
		case <-ctx.Done():
			// Quem respondeu junto com o fim do prazo ainda vale.
			select {
			case r := <-ch:
				out[path] = r
			default:
				out[path] = probeResult{err: errStatfsTimeout}
			}
		}
	}
}

func (p *prober) start(path string) (chan probeResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.inflight[path] {
		return nil, errStatfsStuck
	}
	if len(p.inflight) >= p.limit {
		return nil, errStatfsFull
	}
	p.inflight[path] = true
	ch := make(chan probeResult, 1) // com espaço: a goroutine termina mesmo sem ninguém esperando
	go func() {
		u, err := p.statfs(path)
		p.mu.Lock()
		delete(p.inflight, path)
		p.mu.Unlock()
		ch <- probeResult{usage: u, err: err}
	}()
	return ch, nil
}
