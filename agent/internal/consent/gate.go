package consent

import (
	"log/slog"
	"strings"
	"sync"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/payload"
)

// MaxReported é o limite do contrato (AGENT_LIMITS.maxQueryTextConsents).
const MaxReported = 200

// Gate junta a autorização local com a resposta da plataforma. É o único lugar que decide se um
// texto pode sair.
type Gate struct {
	Store *Store
	// Config devolve a última config remota (nil antes da primeira).
	Config func() *payload.AgentConfig
	Log    *slog.Logger

	mu      sync.Mutex
	refs    []string
	targets map[string]string
}

// Register informa um banco coletado por este processo e para onde a conexão em uso aponta.
func (g *Gate) Register(ref, target string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.targets == nil {
		g.targets = map[string]string{}
	}
	if _, seen := g.targets[ref]; !seen {
		g.refs = append(g.refs, ref)
	}
	g.targets[ref] = target
}

func (g *Gate) remote(ref string) *payload.QueryTextConfig {
	cfg := g.Config()
	if cfg == nil {
		return nil
	}
	for _, in := range cfg.Instances {
		if strings.EqualFold(in.InstanceRef, ref) {
			return in.QueryText
		}
	}
	return nil
}

func same(id *string, local string) bool { return id != nil && strings.EqualFold(*id, local) }

// Allowed devolve o id da autorização em vigor, ou "" se nenhum texto pode ser lido nem enviado.
// Lido a cada ciclo: ligar ou desligar não exige reiniciar o serviço. Qualquer dúvida é "não".
func (g *Gate) Allowed(ref string) string {
	g.mu.Lock()
	target, ok := g.targets[ref]
	g.mu.Unlock()
	if !ok {
		return ""
	}
	r := g.remote(ref)
	if r == nil || r.AcceptedConsentID == nil {
		return ""
	}
	c, err := g.Store.Get(ref, target)
	if err != nil || c == nil || same(r.RevokedConsentID, c.ID) || !same(r.AcceptedConsentID, c.ID) {
		return ""
	}
	return c.ID
}

// Report lista as autorizações para o heartbeat e, antes, apaga as que a plataforma revogou: religar
// exige rodar o comando de novo neste servidor. nil = não deu para ler agora (nada é afirmado).
func (g *Gate) Report() []payload.QueryTextConsent {
	g.mu.Lock()
	refs := append([]string(nil), g.refs...)
	targets := make(map[string]string, len(g.targets))
	for k, v := range g.targets {
		targets[k] = v
	}
	g.mu.Unlock()
	out := []payload.QueryTextConsent{}
	for _, ref := range refs {
		c, err := g.Store.Get(ref, targets[ref])
		if err != nil {
			g.Log.Warn("autorização do texto das consultas ilegível; nenhum texto será enviado", "instance_ref", ref, "err", err)
			return nil
		}
		if c == nil {
			continue
		}
		if r := g.remote(ref); r != nil && same(r.RevokedConsentID, c.ID) {
			if _, err := g.Store.Disable(ref); err != nil {
				// Continua sem enviar: Allowed também confere a revogação.
				g.Log.Error("não foi possível apagar a autorização revogada", "instance_ref", ref, "err", err)
			} else {
				g.Log.Info("texto das consultas desligado pelo app; para religar, rode db query-text on neste servidor", "instance_ref", ref)
			}
			continue
		}
		if len(out) < MaxReported {
			out = append(out, payload.QueryTextConsent{InstanceRef: ref, ConsentID: c.ID, EnabledAt: c.EnabledAt})
		}
	}
	return out
}

// AllowItem confere de novo a autorização de um lote que esperava no buffer: texto lido antes de o
// envio ser desligado não sai depois. Lote ilegível também não sai.
func (g *Gate) AllowItem(it buffer.Item) bool {
	sets, err := payload.QueryTextSets(it)
	if err != nil || len(sets) == 0 {
		return false
	}
	for _, s := range sets {
		if id := g.Allowed(s.InstanceRef); id == "" || !strings.EqualFold(id, s.ConsentID) {
			return false
		}
	}
	return true
}
