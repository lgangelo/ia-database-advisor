import { z } from 'zod';
import { AGENT_LIMITS, databaseEngineSchema, uuidSchema } from './common';

const intervalSchema = z
  .number()
  .int()
  .min(AGENT_LIMITS.minCollectionIntervalSeconds)
  .max(AGENT_LIMITS.maxCollectionIntervalSeconds);

export const agentInstanceConfigSchema = z.object({
  instanceRef: uuidSchema,
  name: z.string().min(1).max(120),
  engine: databaseEngineSchema,
  /** Intervalo de coleta já limitado pela política da organização (E09-05). */
  collectionIntervalSeconds: intervalSchema,
  /**
   * Resposta da plataforma ao consentimento do texto das consultas (D-25, T-176). Não liga nada: o
   * agente só envia textos com o consentimento gravado no servidor dele **e** com o mesmo id em
   * `acceptedConsentId`. `revokedConsentId` faz o agente apagar o consentimento local.
   */
  queryText: z
    .object({ acceptedConsentId: uuidSchema.nullable(), revokedConsentId: uuidSchema.nullable() })
    .optional(),
});
export type AgentInstanceConfig = z.infer<typeof agentInstanceConfigSchema>;

/**
 * `GET /agent/v1/config` (assinado). Também devolvido em `ETag`: com `If-None-Match` igual ao
 * `configVersion` atual, a resposta é `304` sem corpo.
 */
export const agentConfigResponseSchema = z.object({
  schemaVersion: z.literal(1),
  /** Hash do conteúdo (hex). Muda sempre que qualquer campo muda. */
  configVersion: z.string().regex(/^[a-f0-9]{16,64}$/),
  agentId: uuidSchema,
  heartbeatIntervalSeconds: z
    .number()
    .int()
    .min(AGENT_LIMITS.minHeartbeatIntervalSeconds)
    .max(AGENT_LIMITS.maxHeartbeatIntervalSeconds),
  collection: z.object({
    minIntervalSeconds: intervalSchema,
    maxIntervalSeconds: intervalSchema,
  }),
  telemetry: z.object({
    maxBodyBytes: z.number().int().min(1).max(AGENT_LIMITS.maxBodyBytes),
    maxItemsPerBatch: z.number().int().min(1).max(AGENT_LIMITS.maxItemsPerBatch),
    maxSamplesPerBatch: z.number().int().min(1).max(AGENT_LIMITS.maxSamplesPerBatch),
  }),
  /**
   * Coleta de métricas do servidor (E09-25, T-121). Ausente = desligada: o agente só coleta e só
   * envia `host` no lote quando o campo vem com `enabled: true`.
   */
  hostMetrics: z
    .object({
      enabled: z.boolean(),
      intervalSeconds: intervalSchema,
    })
    .optional(),
  /**
   * Quem causa os bloqueios (T-123). Ausente = desligado: o agente só consulta e só envia
   * `blocking` no lote quando o campo vem com `enabled: true`.
   */
  blockingSessions: z.object({ enabled: z.boolean() }).optional(),
  /** Bancos que este agente coleta. Vazio até o primeiro banco ser cadastrado. */
  instances: z.array(agentInstanceConfigSchema).max(100),
});
export type AgentConfigResponse = z.infer<typeof agentConfigResponseSchema>;
