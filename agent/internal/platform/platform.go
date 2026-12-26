// Package platform fala com o Agent Gateway (/agent/v1): enrollment, heartbeat e config remota.
// O envio de telemetria passa pelo buffer e pelo transport.Forwarder.
package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"time"

	"advisor/agent/internal/buffer"
	"advisor/agent/internal/identity"
	"advisor/agent/internal/logging"
	"advisor/agent/internal/payload"
	"advisor/agent/internal/transport"
)

// Caminhos do Agent Gateway (API_CONTRACTS §2.2).
const (
	PathEnroll    = "/agent/v1/enroll"
	PathHeartbeat = "/agent/v1/heartbeat"
	PathConfig    = "/agent/v1/config"
	PathTelemetry = "/agent/v1/telemetry"
)

// DefaultHeartbeatInterval vale até a plataforma informar outro.
const DefaultHeartbeatInterval = 30 * time.Second

// ErrEnrollmentRejected: token inválido, expirado ou já usado.
var ErrEnrollmentRejected = errors.New("token de enrollment recusado: inválido, expirado ou já usado. Gere um comando novo no app")

// Machine descreve a máquina no enrollment.
type Machine struct {
	Hostname  string
	OSVersion string
}

// Enroll troca o token de uso único pela credencial individual (POST /agent/v1/enroll, sem
// assinatura) e devolve a identidade a gravar e o intervalo de heartbeat.
func Enroll(ctx context.Context, client *transport.Client, token, version string, m Machine, now time.Time) (identity.Identity, time.Duration, error) {
	body, err := json.Marshal(payload.EnrollRequest{
		SchemaVersion:   payload.SchemaVersion,
		EnrollmentToken: token,
		Agent: payload.EnrollAgent{
			Hostname:  m.Hostname,
			OS:        runtime.GOOS,
			OSVersion: m.OSVersion,
			Arch:      runtime.GOARCH,
			Version:   version,
		},
	})
	if err != nil {
		return identity.Identity{}, 0, err
	}
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	resp, err := client.Do(ctx, http.MethodPost, PathEnroll, body, h)
	if err != nil {
		return identity.Identity{}, 0, fmt.Errorf("não foi possível falar com a plataforma: %w", err)
	}
	switch {
	case resp.Status == http.StatusUnauthorized:
		return identity.Identity{}, 0, ErrEnrollmentRejected
	case resp.Status != http.StatusCreated && resp.Status != http.StatusOK:
		res := transport.Classify(resp, now)
		return identity.Identity{}, 0, fmt.Errorf("enrollment recusado: %w", res.Err)
	}
	var er payload.EnrollResponse
	if err := json.Unmarshal(resp.Body, &er); err != nil {
		return identity.Identity{}, 0, errors.New("resposta de enrollment fora do contrato")
	}
	if er.Credential.Type != "secret" {
		return identity.Identity{}, 0, fmt.Errorf("tipo de credencial não suportado: %q", er.Credential.Type)
	}
	id := identity.Identity{AgentID: er.AgentID, Secret: logging.NewSecret(er.Credential.Secret), EnrolledAt: now.UTC()}
	if err := id.Validate(); err != nil {
		return identity.Identity{}, 0, err
	}
	// Fora dos limites do contrato vale o padrão (o heartbeat seguinte pode trazer outro).
	interval := time.Duration(er.HeartbeatIntervalSeconds) * time.Second
	if !ValidHeartbeatInterval(interval) {
		interval = DefaultHeartbeatInterval
	}
	return id, interval, nil
}

// Session mantém o estado da conversa com a plataforma: heartbeat e config remota.
type Session struct {
	Client   *transport.Client
	Breaker  *transport.Breaker
	Log      *slog.Logger
	Version  string
	Hostname string
	Started  time.Time
	Buffer   func(ctx context.Context) (buffer.Stats, error)
	Now      func() time.Time
	// QueryTextConsents lista as autorizações do texto das consultas (consent.Gate.Report). nil, ou
	// devolvendo nil: o heartbeat não afirma nada. Definida antes de a sessão começar a rodar.
	QueryTextConsents func() []payload.QueryTextConsent

	mu              sync.Mutex
	interval        time.Duration
	config          *payload.AgentConfig
	droppedBaseline int64
	baselineSet     bool
	collectors      []func() []payload.CollectorStatus
	hostStatus      func() []payload.CollectorStatus
	intervals       map[string]time.Duration // último intervalo de coleta efetivo por instância
}

// MaxCollectorsPerHeartbeat é o limite do contrato (AGENT_LIMITS.maxCollectorsPerHeartbeat).
const MaxCollectorsPerHeartbeat = 200

// AddCollectorStatus registra uma fonte do estado dos coletores, lida a cada heartbeat.
func (s *Session) AddCollectorStatus(f func() []payload.CollectorStatus) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.collectors = append(s.collectors, f)
}

// SetHostStatus registra o estado dos coletores do servidor (T-121). Fica fora de collectors
// porque não é banco: não conta para o aviso de "nenhum banco cadastrado".
func (s *Session) SetHostStatus(f func() []payload.CollectorStatus) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hostStatus = f
}

// collectorStatuses junta as fontes; a lista nunca vai null e respeita o limite do contrato.
func (s *Session) collectorStatuses() []payload.CollectorStatus {
	s.mu.Lock()
	sources := append([]func() []payload.CollectorStatus(nil), s.collectors...)
	if s.hostStatus != nil { // por último: se passar do limite, os bancos têm preferência
		sources = append(sources, s.hostStatus)
	}
	s.mu.Unlock()
	out := []payload.CollectorStatus{}
	for _, f := range sources {
		out = append(out, f()...)
	}
	if len(out) > MaxCollectorsPerHeartbeat {
		s.Log.Warn("estado de coletores acima do limite do heartbeat; excedente omitido", "total", len(out))
		out = out[:MaxCollectorsPerHeartbeat]
	}
	return out
}

// HeartbeatInterval é o intervalo atual (da plataforma, ou o padrão).
func (s *Session) HeartbeatInterval() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.interval <= 0 {
		return DefaultHeartbeatInterval
	}
	return s.interval
}

// SetHeartbeatInterval ajusta o intervalo (ex.: valor do enrollment). Fora dos limites do
// contrato (15 s a 1 h), o valor é ignorado e o intervalo atual continua valendo.
func (s *Session) SetHeartbeatInterval(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setHeartbeatLocked(d, "plataforma")
}

// setHeartbeatLocked aplica o intervalo se estiver na faixa do contrato; s.mu já está travado.
func (s *Session) setHeartbeatLocked(d time.Duration, source string) {
	if !ValidHeartbeatInterval(d) {
		if s.Log != nil {
			s.Log.Warn("intervalo de heartbeat fora dos limites ignorado", "source", source,
				"got_s", int64(d/time.Second), "min_s", int64(MinHeartbeatInterval/time.Second), "max_s", int64(MaxHeartbeatInterval/time.Second))
		}
		return
	}
	s.interval = d
}

// Config devolve a última config remota recebida (nil antes da primeira).
func (s *Session) Config() *payload.AgentConfig {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.config
}

func (s *Session) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// Heartbeat envia o estado do agente e, se a plataforma tiver config nova, busca a config.
// Respeita o circuit breaker compartilhado com o envio de telemetria.
func (s *Session) Heartbeat(ctx context.Context) error {
	if err := s.Breaker.Allow(); err != nil {
		return nil
	}
	req, err := s.heartbeatRequest(ctx)
	if err != nil {
		s.Breaker.Release()
		return err
	}
	body, err := json.Marshal(req)
	if err != nil {
		s.Breaker.Release()
		return err
	}
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	resp, err := s.Client.Do(ctx, http.MethodPost, PathHeartbeat, body, h)
	if err != nil {
		if ctx.Err() != nil {
			s.Breaker.Release()
			return nil
		}
		s.Breaker.Failure()
		return fmt.Errorf("heartbeat: %w", err)
	}
	res := transport.Classify(resp, s.now())
	switch res.Class {
	case transport.Delivered:
		s.Breaker.Success()
	case transport.Unauthorized:
		s.Breaker.Trip()
		s.Log.Error(transport.UnauthorizedMessage(res), "status", res.Status, "code", res.Code)
		return nil
	case transport.Rejected:
		s.Breaker.Success()
		return fmt.Errorf("heartbeat recusado pela plataforma: %w", res.Err)
	default:
		s.Breaker.Failure()
		return fmt.Errorf("heartbeat: %w", res.Err)
	}

	var hr payload.HeartbeatResponse
	if err := json.Unmarshal(resp.Body, &hr); err != nil {
		return errors.New("resposta de heartbeat fora do contrato")
	}
	s.checkClock(hr.ServerTime)
	if hr.HeartbeatIntervalSeconds > 0 {
		s.SetHeartbeatInterval(time.Duration(hr.HeartbeatIntervalSeconds) * time.Second)
	}
	s.Log.Debug("heartbeat aceito", "config_version", hr.ConfigVersion)
	if cur := s.Config(); cur == nil || cur.ConfigVersion != hr.ConfigVersion {
		return s.FetchConfig(ctx)
	}
	return nil
}

func (s *Session) heartbeatRequest(ctx context.Context) (payload.HeartbeatRequest, error) {
	st, err := s.Buffer(ctx)
	if err != nil {
		return payload.HeartbeatRequest{}, fmt.Errorf("ler buffer: %w", err)
	}
	s.mu.Lock()
	// "Lotes descartados por limite de tamanho desde o início do processo" (contrato).
	if !s.baselineSet {
		s.droppedBaseline = st.Dropped[buffer.DropCapacity]
		s.baselineSet = true
	}
	dropped := st.Dropped[buffer.DropCapacity] - s.droppedBaseline
	var cv *string
	if s.config != nil {
		v := s.config.ConfigVersion
		cv = &v
	}
	s.mu.Unlock()

	var oldest *time.Time
	if !st.OldestAt.IsZero() {
		o := st.OldestAt.UTC()
		oldest = &o
	}
	uptime := int64(s.now().Sub(s.Started).Seconds())
	if uptime < 0 {
		uptime = 0
	}
	req := payload.HeartbeatRequest{
		SchemaVersion: payload.SchemaVersion,
		AgentVersion:  s.Version,
		Hostname:      s.Hostname,
		UptimeSeconds: uptime,
		ConfigVersion: cv,
		Buffer:        payload.HeartbeatBuffer{Bytes: st.Bytes, OldestAt: oldest, DroppedBatches: dropped},
		Collectors:    s.collectorStatuses(),
	}
	if s.QueryTextConsents != nil {
		if list := s.QueryTextConsents(); list != nil {
			req.QueryTextConsents = &list
		}
	}
	return req, nil
}

// checkClock avisa quando o relógio local diverge do da plataforma: acima de 5 min as
// assinaturas passam a ser recusadas (AGENT_CLOCK_SKEW).
func (s *Session) checkClock(server time.Time) {
	if server.IsZero() {
		return
	}
	skew := s.now().Sub(server)
	if skew < 0 {
		skew = -skew
	}
	switch {
	case skew > 4*time.Minute:
		s.Log.Error("relógio do servidor muito diferente do da plataforma; ajuste o NTP", "skew_s", int(skew.Seconds()))
	case skew > time.Minute:
		s.Log.Warn("relógio do servidor diferente do da plataforma; confira o NTP", "skew_s", int(skew.Seconds()))
	}
}

// FetchConfig busca a config remota (GET /agent/v1/config, com If-None-Match).
func (s *Session) FetchConfig(ctx context.Context) error {
	h := http.Header{}
	if cur := s.Config(); cur != nil {
		h.Set("If-None-Match", `"`+cur.ConfigVersion+`"`)
	}
	resp, err := s.Client.Do(ctx, http.MethodGet, PathConfig, nil, h)
	if err != nil {
		return fmt.Errorf("config remota: %w", err)
	}
	if resp.Status == http.StatusNotModified {
		return nil
	}
	if resp.Status != http.StatusOK {
		res := transport.Classify(resp, s.now())
		if res.Class == transport.Unauthorized {
			s.Breaker.Trip()
			s.Log.Error(transport.UnauthorizedMessage(res), "status", res.Status, "code", res.Code)
			return nil
		}
		return fmt.Errorf("config remota: %w", res.Err)
	}
	var cfg payload.AgentConfig
	dec := json.NewDecoder(bytes.NewReader(resp.Body))
	if err := dec.Decode(&cfg); err != nil || cfg.ConfigVersion == "" {
		return errors.New("config remota fora do contrato")
	}
	s.mu.Lock()
	s.config = &cfg
	if cfg.HeartbeatIntervalSeconds > 0 {
		s.setHeartbeatLocked(time.Duration(cfg.HeartbeatIntervalSeconds)*time.Second, "config remota")
	}
	s.mu.Unlock()
	engines := make([]string, 0, len(cfg.Instances))
	for _, in := range cfg.Instances {
		engines = append(engines, in.Engine)
	}
	s.Log.Info("config remota recebida",
		"config_version", cfg.ConfigVersion,
		"instances", len(cfg.Instances),
		"engines", strings.Join(engines, ","),
		"heartbeat_interval_s", cfg.HeartbeatIntervalSeconds,
	)
	s.mu.Lock()
	registered := len(s.collectors)
	s.mu.Unlock()
	if len(cfg.Instances) > 0 && registered == 0 {
		s.Log.Warn("há bancos configurados na plataforma, mas nenhum está cadastrado neste agente (advisor-agent db add)")
	}
	return nil
}

// TelemetryDelivered registra a resposta 202 de um lote de telemetria (uso em
// transport.Forwarder.OnDelivered).
func TelemetryDelivered(log *slog.Logger) func(buffer.Item, transport.Result) {
	return func(it buffer.Item, res transport.Result) {
		if it.Kind != string(payload.KindTelemetry) && it.Kind != string(payload.KindHostTelemetry) {
			return
		}
		var acc payload.TelemetryAccepted
		if err := json.Unmarshal(res.Body, &acc); err != nil {
			log.Warn("resposta de telemetria fora do contrato", "batch_id", it.ID, "status", res.Status)
			return
		}
		log.Info("telemetria aceita", "batch_id", acc.BatchID, "samples", acc.Samples,
			"duplicate", acc.Duplicate, "dropped_samples", acc.DroppedSamples)
		if acc.DroppedSamples > 0 {
			log.Warn("plataforma descartou amostras pelo limite de séries por banco",
				"batch_id", acc.BatchID, "dropped_samples", acc.DroppedSamples)
		}
	}
}
