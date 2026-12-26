// Package querytext envia o texto das consultas que já aparecem nas estatísticas, sem valores e uma
// vez por identificador (D-25, T-178). Só lê o banco com o envio autorizado neste servidor e
// reconhecido pela plataforma (consent.Gate). O texto original nunca vai para log nem para o buffer.
package querytext

import (
	"context"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/sqltext"
)

// Placeholder é trocado, nos scripts query_text.sql, pela lista de identificadores.
const Placeholder = "@query_ids@"

const (
	// Timeout é o teto da leitura: um complemento não pode gastar o tempo do ciclo.
	Timeout = 5 * time.Second
	// forgetAfter: consulta que não aparece há tanto tempo é esquecida; se voltar, o texto vai de
	// novo. Tem de ser menor que o prazo de guarda da plataforma (30 dias).
	forgetAfter = 7 * 24 * time.Hour
	// maxKnown limita a memória. Passou disso, recomeça: reenviar um texto não muda nada lá.
	maxKnown = 20000
	// maxTries: texto que não está mais no cache do banco deixa de ser procurado.
	maxTries = 10
)

// Formato do identificador em cada banco. Ele entra no texto do script, então nada passa sem conferir.
var idRe = map[string]*regexp.Regexp{
	sqltext.SQLServer:  regexp.MustCompile(`^0x[0-9A-F]{16}$`),
	sqltext.PostgreSQL: regexp.MustCompile(`^-?[0-9]{1,19}$`),
	sqltext.Oracle:     regexp.MustCompile(`^[0-9a-z]{13}$`),
}

// Raw é um texto como o banco devolveu. Database vazio: vale para qualquer banco com esse id.
type Raw struct{ Database, ID, Text string }

// Sink recebe o lote pronto (buffer.Store implementa).
type Sink interface {
	Enqueue(ctx context.Context, it buffer.Item) (dropped int, err error)
}

// Sender é o envio de uma instância.
type Sender struct {
	Engine string
	Ref    string
	// Allowed devolve o id da autorização em vigor; "" = não ler nem enviar. nil = nunca.
	Allowed func() string
	// Read roda query_text.sql; ids já vem pronto para substituir Placeholder.
	Read func(ctx context.Context, ids string) ([]Raw, error)
	// Code resume um erro do banco sem o texto da mensagem, que poderia citar o comando.
	Code func(error) string
	Log  *slog.Logger
	Now  func() time.Time

	mu      sync.Mutex
	consent string
	known   map[key]*state
}

type key struct{ database, id string }

type state struct {
	seen  time.Time
	sent  bool
	tries int
}

// Send procura o texto das consultas de items que ainda não foram enviadas e grava um lote próprio.
// Falha aqui é só um aviso: as métricas já seguiram.
func (s *Sender) Send(ctx context.Context, sink Sink, agentVersion string, items []payload.TelemetryItem) {
	if s == nil || s.Allowed == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	consent := s.Allowed()
	if consent != s.consent {
		s.consent, s.known = consent, nil // autorização nova: a plataforma começou do zero
	}
	if consent == "" {
		return
	}
	pending := s.pending(items)
	if len(pending) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	rows, err := s.Read(ctx, s.list(pending))
	if err != nil {
		s.Log.Warn("não foi possível ler o texto das consultas; as métricas seguem", "instance_ref", s.Ref, "code", s.Code(err))
		return
	}
	found := map[key]string{}
	for _, r := range rows {
		k := key{r.Database, r.ID}
		if _, dup := found[k]; !dup && r.Text != "" {
			found[k] = r.Text
		}
	}
	var texts []payload.QueryText
	var done []key
	for _, k := range pending {
		raw, ok := found[k]
		if !ok {
			raw, ok = found[key{"", k.id}]
		}
		if !ok {
			continue
		}
		t := payload.QueryText{Database: k.database, QueryID: k.id}
		if clean, ok := sqltext.Clean(s.Engine, raw); ok {
			t.Text = &clean
		}
		texts, done = append(texts, t), append(done, k)
	}
	if len(texts) == 0 || s.Allowed() != consent { // desligado durante a leitura
		return
	}
	if err := s.enqueue(ctx, sink, agentVersion, consent, texts); err != nil {
		s.Log.Warn("texto das consultas não gravado no buffer; nova tentativa no próximo ciclo", "instance_ref", s.Ref, "err", err)
		return
	}
	for _, k := range done {
		s.known[k].sent = true
	}
}

// pending atualiza a memória com as consultas de items e devolve as que faltam, no limite do lote:
// primeiro as menos procuradas, para um texto que sumiu do cache não segurar os outros.
func (s *Sender) pending(items []payload.TelemetryItem) []key {
	now := s.Now()
	for k, st := range s.known {
		if now.Sub(st.seen) > forgetAfter {
			delete(s.known, k)
		}
	}
	if s.known == nil || len(s.known) > maxKnown {
		s.known = map[key]*state{}
	}
	var out []key
	for _, it := range items {
		for _, m := range it.Metrics {
			k := key{m.Labels["database"], m.Labels["query_id"]}
			if m.Name != "db_statement_executions" || k.database == "" || !idRe[s.Engine].MatchString(k.id) {
				continue
			}
			st := s.known[k]
			if st == nil {
				st = &state{}
				s.known[k] = st
			}
			st.seen = now
			if !st.sent && st.tries < maxTries && !slices.Contains(out, k) {
				out = append(out, k)
			}
		}
	}
	slices.SortStableFunc(out, func(a, b key) int { return s.known[a].tries - s.known[b].tries })
	out = out[:min(len(out), payload.MaxQueryTexts)]
	for _, k := range out {
		s.known[k].tries++
	}
	return out
}

func (s *Sender) list(keys []key) string {
	var ids []string
	for _, k := range keys {
		id := k.id
		if s.Engine == sqltext.Oracle {
			id = "'" + id + "'"
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return strings.Join(ids, ",")
}

func (s *Sender) enqueue(ctx context.Context, sink Sink, agentVersion, consent string, texts []payload.QueryText) error {
	batch, err := payload.NewQueryTextBatch(s.Now(), agentVersion, payload.QueryTextSet{InstanceRef: s.Ref, ConsentID: consent, Texts: texts})
	if err != nil {
		return err
	}
	it, err := payload.ToItem(batch)
	if err != nil {
		return err
	}
	_, err = sink.Enqueue(ctx, it)
	return err
}
