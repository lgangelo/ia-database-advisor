import { z } from 'zod';
import {
  AGENT_LIMITS,
  agentErrorSchema,
  collectorIdSchema,
  semverSchema,
  utcDateTimeSchema,
  uuidSchema,
} from './common';

export const collectorStateSchema = z.enum(['starting', 'ok', 'error', 'disabled']);
export type CollectorState = z.infer<typeof collectorStateSchema>;

export const collectorStatusSchema = z.object({
  id: collectorIdSchema,
  /** Instância coletada; `null` para coletores do próprio agente. */
  instanceRef: uuidSchema.nullable(),
  state: collectorStateSchema,
  lastSuccessAt: utcDateTimeSchema.nullable(),
  lastError: agentErrorSchema.nullable(),
});
export type CollectorStatus = z.infer<typeof collectorStatusSchema>;

/**
 * Consentimento para enviar o texto das consultas de um banco (D-25, T-176). Nasce no servidor do
 * cliente, pelo comando `db query-text on`, com um id aleatório que a plataforma não escolhe.
 */
export const queryTextConsentSchema = z.strictObject({
  instanceRef: uuidSchema,
  consentId: uuidSchema,
  enabledAt: utcDateTimeSchema,
});
export type QueryTextConsent = z.infer<typeof queryTextConsentSchema>;

/** `POST /agent/v1/heartbeat` (assinado). */
export const agentHeartbeatRequestSchema = z.object({
  schemaVersion: z.literal(1),
  agentVersion: semverSchema,
  hostname: z.string().min(1).max(253),
  uptimeSeconds: z.number().int().min(0),
  /** `configVersion` em uso pelo agente; `null` antes da primeira config. */
  configVersion: z.string().max(64).nullable(),
  buffer: z.object({
    bytes: z.number().int().min(0),
    /** Amostra mais antiga ainda não enviada; `null` com o buffer vazio. */
    oldestAt: utcDateTimeSchema.nullable(),
    /** Lotes descartados por limite de tamanho desde o início do processo. */
    droppedBatches: z.number().int().min(0),
  }),
  collectors: z.array(collectorStatusSchema).max(AGENT_LIMITS.maxCollectorsPerHeartbeat),
  /**
   * Bancos com o texto das consultas ligado neste servidor. Lista vazia = nenhum (a plataforma
   * desliga e apaga o que tinha). Ausente = agente antigo ou arquivo ilegível agora: nada muda.
   */
  queryTextConsents: z
    .array(queryTextConsentSchema)
    .max(AGENT_LIMITS.maxQueryTextConsents)
    .optional(),
});
export type AgentHeartbeatRequest = z.infer<typeof agentHeartbeatRequestSchema>;

export const agentHeartbeatResponseSchema = z.object({
  schemaVersion: z.literal(1),
  /** Hora do servidor (o agente compara com a sua para avisar de relógio errado). */
  serverTime: utcDateTimeSchema,
  /** Diferente do que o agente usa → buscar `GET /agent/v1/config`. */
  configVersion: z.string().max(64),
  heartbeatIntervalSeconds: z
    .number()
    .int()
    .min(AGENT_LIMITS.minHeartbeatIntervalSeconds)
    .max(AGENT_LIMITS.maxHeartbeatIntervalSeconds),
});
export type AgentHeartbeatResponse = z.infer<typeof agentHeartbeatResponseSchema>;
