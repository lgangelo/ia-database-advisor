/**
 * Chaves de recursos e limites (E06-01). O catálogo de planos (billing) e quem aplica os limites
 * (entitlements) usam as mesmas chaves; o código pergunta por chave, nunca por nome de plano.
 */
export const FEATURE_KEYS = [
  'agents.enroll',
  'telemetry.ingest',
  /** Métricas do sistema operacional do servidor do agente (E09-25, D-22, T-121). */
  'host_metrics.collect',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export const LIMIT_KEYS = [
  /** Agentes não revogados por organização. */
  'agents.max',
  /** Bancos cadastrados (não removidos) por organização. */
  'instances.max',
  /** Menor intervalo de coleta que a config remota entrega (segundos). */
  'collection.min_interval_seconds',
  /** Amostras por lote de telemetria (o contrato aceita até 5 000). */
  'telemetry.max_samples_per_batch',
  /** Séries distintas por banco nas últimas 24 h (controle de cardinalidade). */
  'telemetry.max_series_per_instance',
  /** Séries distintas de métricas do servidor (host_*) por agente nas últimas 24 h (T-121). */
  'telemetry.max_host_series_per_agent',
  /** Lotes de telemetria por agente por minuto. */
  'telemetry.max_batches_per_minute',
  /** Painéis personalizados (não removidos) por organização (E10-10). */
  'panels.max',
  /** Widgets por painel personalizado (E10-10); o schema do layout tem teto técnico de 60. */
  'panels.max_widgets',
  /** Destinos de alerta (e-mail e Telegram) por organização (E14). */
  'alerts.max_destinations',
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
