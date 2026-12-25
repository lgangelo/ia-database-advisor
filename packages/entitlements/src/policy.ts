import { z } from 'zod';

/**
 * Chaves de features e limites (ARCHITECTURE §4, ROADMAP §3.1). O código pergunta por chave;
 * nunca por nome de plano. Nesta fase todas as organizações recebem a mesma política "piloto",
 * lida de configuração. Quando o billing voltar, muda só a fonte (`EntitlementPolicySource`).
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
  /** Destinos de aviso (e-mail e Telegram) por organização (E14). */
  'alerts.max_destinations',
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

/** `null` = sem limite. */
export interface EntitlementPolicy {
  readonly name: string;
  readonly features: Readonly<Record<FeatureKey, boolean>>;
  readonly limits: Readonly<Record<LimitKey, number | null>>;
}

/**
 * Política piloto padrão. Os limites de volume protegem a plataforma (não são decisão comercial);
 * quantidade de agentes e bancos fica sem limite até a decisão P-24.
 */
export const DEFAULT_PILOT_POLICY: EntitlementPolicy = Object.freeze({
  name: 'piloto',
  features: Object.freeze({
    'agents.enroll': true,
    'telemetry.ingest': true,
    // Liberado no piloto (D-22). A venda como adicional depende de decisão comercial (D-01).
    'host_metrics.collect': true,
  }),
  limits: Object.freeze({
    'agents.max': null,
    'instances.max': null,
    'collection.min_interval_seconds': 15,
    'telemetry.max_samples_per_batch': 5000,
    'telemetry.max_series_per_instance': 10_000,
    // 16 métricas, 7 delas com até 20 séries (HOST_SERIES_PER_METRIC): 149 por coleta. Folga para
    // montagens, discos e interfaces que mudam ao longo do dia.
    'telemetry.max_host_series_per_agent': 1000,
    'telemetry.max_batches_per_minute': 60,
    // Painéis (E10-10): valores técnicos de segurança (tamanho de JSON e de consulta por tela),
    // não decisão comercial.
    'panels.max': 200,
    'panels.max_widgets': 40,
    // Teto técnico contra envio em massa, não decisão comercial.
    'alerts.max_destinations': 50,
  }),
});

const limitValue = z.number().int().min(0).nullable();

/** Sobrescritas parciais vindas de `ENTITLEMENTS_PILOT_POLICY` (JSON). Chave desconhecida = erro. */
export const pilotPolicyOverridesSchema = z
  .object({
    features: z
      .object(Object.fromEntries(FEATURE_KEYS.map((k) => [k, z.boolean()])))
      .partial()
      .strict(),
    limits: z
      .object(Object.fromEntries(LIMIT_KEYS.map((k) => [k, limitValue])))
      .partial()
      .strict()
      .refine(
        (l) =>
          l['collection.min_interval_seconds'] === undefined ||
          (l['collection.min_interval_seconds'] !== null &&
            (l['collection.min_interval_seconds'] as number) >= 15 &&
            (l['collection.min_interval_seconds'] as number) <= 3600),
        { message: 'collection.min_interval_seconds precisa estar entre 15 e 3600' },
      )
      .refine(
        (l) =>
          l['telemetry.max_samples_per_batch'] === undefined ||
          (l['telemetry.max_samples_per_batch'] !== null &&
            (l['telemetry.max_samples_per_batch'] as number) >= 1 &&
            (l['telemetry.max_samples_per_batch'] as number) <= 5000),
        { message: 'telemetry.max_samples_per_batch precisa estar entre 1 e 5000' },
      ),
  })
  .partial()
  .strict();

/** Monta a política piloto a partir do JSON de configuração (vazio = padrão). Falha rápido se inválido. */
export function pilotPolicyFromConfig(json: string | undefined): EntitlementPolicy {
  if (!json || json.trim() === '') return DEFAULT_PILOT_POLICY;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('ENTITLEMENTS_PILOT_POLICY não é um JSON válido');
  }
  const parsed = pilotPolicyOverridesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`ENTITLEMENTS_PILOT_POLICY inválida: ${issues}`);
  }
  return Object.freeze({
    name: 'piloto',
    features: Object.freeze({
      ...DEFAULT_PILOT_POLICY.features,
      ...(parsed.data.features as Partial<Record<FeatureKey, boolean>>),
    }),
    limits: Object.freeze({
      ...DEFAULT_PILOT_POLICY.limits,
      ...(parsed.data.limits as Partial<Record<LimitKey, number | null>>),
    }),
  });
}
