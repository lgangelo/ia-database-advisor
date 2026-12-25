package collect

import (
	"sort"
	"strings"
	"time"
	"unicode"

	"advisor/agent/internal/payload"
)

// BlockingTimeout é o teto da consulta de quem causa o bloqueio (T-123): é um complemento e não
// pode gastar o tempo do ciclo, que ainda precisa gravar as outras coletas no buffer.
const BlockingTimeout = 5 * time.Second

// maxClientText é o limite do contrato para usuário e programa (clientTextSchema).
const maxClientText = 128

// maxBlockedCount é o limite do contrato para blockedCount.
const maxBlockedCount = 1_000_000

// HasBlocked diz se a coleta de locks achou alguma sessão bloqueada.
func HasBlocked(items []payload.TelemetryItem) bool {
	for _, it := range items {
		for _, m := range it.Metrics {
			if m.Name == "db_blocked_sessions" && m.Value > 0 {
				return true
			}
		}
	}
	return false
}

// ClientText limpa um texto escolhido pelo cliente do banco (usuário, programa): só caracteres
// visíveis, espaços juntos e no máximo 128 caracteres. Vazio = nil. O que o contrato recusa
// (controle, invisíveis, inversão de direção) vira espaço: um nome estranho não pode fazer a
// plataforma recusar o lote.
func ClientText(s string) *string {
	s = strings.Map(func(r rune) rune {
		if r == unicode.ReplacementChar || !unicode.IsPrint(r) {
			return ' '
		}
		return r
	}, s)
	r := []rune(strings.Join(strings.Fields(s), " "))
	if len(r) > maxClientText {
		r = r[:maxClientText]
	}
	if s = strings.TrimSpace(string(r)); s == "" {
		return nil
	}
	return &s
}

// OpenMs converte o tempo da transação. nil = a engine não informou; negativo (relógio) = 0.
func OpenMs(v any) *int64 {
	f, ok := Num(v)
	if !ok {
		return nil
	}
	ms := max(int64(f), 0)
	return &ms
}

// OptFlag converte um sim/não que pode vir nulo.
func OptFlag(v any) *bool {
	f, ok := Num(v)
	if !ok {
		return nil
	}
	b := f != 0
	return &b
}

// NewBlockingSnapshot monta a foto: quem segura mais sessões primeiro, até o limite do contrato.
// nil = ninguém segurando.
func NewBlockingSnapshot(ref string, at time.Time, sessions []payload.BlockingSession) *payload.BlockingSnapshot {
	out := make([]payload.BlockingSession, 0, len(sessions))
	for _, s := range sessions {
		if s.BlockedCount < 1 {
			continue
		}
		s.BlockedCount = min(s.BlockedCount, maxBlockedCount)
		out = append(out, s)
	}
	if len(out) == 0 {
		return nil
	}
	open := func(s payload.BlockingSession) int64 {
		if s.TransactionOpenMs == nil {
			return -1
		}
		return *s.TransactionOpenMs
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].BlockedCount != out[j].BlockedCount {
			return out[i].BlockedCount > out[j].BlockedCount
		}
		if a, b := open(out[i]), open(out[j]); a != b {
			return a > b
		}
		return deref(out[i].SessionID) < deref(out[j].SessionID)
	})
	if len(out) > payload.MaxBlockingSessions {
		out = out[:payload.MaxBlockingSessions]
	}
	return &payload.BlockingSnapshot{InstanceRef: ref, CollectedAt: at.UTC().Truncate(time.Millisecond), Sessions: out}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// BlockEdge é uma espera: Waiter está parado por causa de Blocker.
type BlockEdge struct{ Waiter, Blocker int64 }

// RootBlockers acha a origem de cada cadeia (bloqueia e não espera ninguém) e conta quantas
// sessões ela segura, direta ou indiretamente. Num impasse (deadlock ainda não desfeito) todos
// esperam alguém, então não há origem.
func RootBlockers(edges []BlockEdge) map[int64]int {
	waiting := map[int64]bool{}
	held := map[int64][]int64{}
	for _, e := range edges {
		if e.Waiter == e.Blocker { // paralelismo da própria sessão
			continue
		}
		waiting[e.Waiter] = true
		held[e.Blocker] = append(held[e.Blocker], e.Waiter)
	}
	out := map[int64]int{}
	for root := range held {
		if waiting[root] {
			continue
		}
		seen := map[int64]bool{}
		queue := []int64{root}
		for len(queue) > 0 {
			next := held[queue[0]]
			queue = queue[1:]
			for _, w := range next {
				if !seen[w] {
					seen[w] = true
					queue = append(queue, w)
				}
			}
		}
		out[root] = len(seen)
	}
	return out
}
