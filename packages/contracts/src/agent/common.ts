import { z } from 'zod';
import { MAX_LABEL_VALUE_LENGTH, RESERVED_LABELS, engineSchema } from '../metrics/catalog';

/**
 * Contrato Agente ↔ API (`/agent/v1`), versão 1 (E09-01).
 *
 * Fonte única: estes schemas zod. Os arquivos `schemas/agent/*.schema.json` (JSON Schema 2020-12)
 * são gerados a partir deles (`pnpm --filter @advisor/contracts generate:agent-schemas`) e usados
 * pelo agente Go; um teste falha se o JSON commitado divergir do gerado (DECISIONS T-30).
 *
 * Regra para os dois lados: só construções que o JSON Schema expressa (tipos, enum, pattern sem
 * lookahead — o Go usa RE2 —, tamanhos). O que não cabe no JSON Schema (ex.: total de amostras por
 * lote) é regra do servidor e fica documentado em API_CONTRACTS §2.
 */
export const AGENT_SCHEMA_VERSION = 1 as const;

/** Limites do contrato (o servidor pode aplicar limites menores pela política de entitlements). */
export const AGENT_LIMITS = {
  /** Corpo como chega na rede (gzip ou não). */
  maxBodyBytes: 1024 * 1024,
  /** Corpo depois de descomprimido (proteção contra bomba de compressão). */
  maxDecompressedBytes: 8 * 1024 * 1024,
  maxItemsPerBatch: 500,
  maxSamplesPerBatch: 5000,
  maxLabelsPerMetric: 16,
  maxLabelValueLength: MAX_LABEL_VALUE_LENGTH,
  maxCollectorsPerHeartbeat: 200,
  maxQueryTextConsents: 200,
  maxQueryTextsPerInstance: 50,
  minHeartbeatIntervalSeconds: 15,
  maxHeartbeatIntervalSeconds: 3600,
  minCollectionIntervalSeconds: 15,
  maxCollectionIntervalSeconds: 3600,
} as const;

/**
 * Rótulos que o backend injeta a partir da identidade do agente e da instância registrada
 * (ARCHITECTURE I-05). Enviados pelo agente → lote rejeitado.
 */
export const RESERVED_METRIC_LABELS = [...RESERVED_LABELS, 'agent_id', 'job', 'instance'] as const;

export const uuidSchema = z.uuid();

/** Data e hora em UTC com `Z` (RFC 3339), ex.: `2026-12-20T14:00:00Z`. */
export const utcDateTimeSchema = z.iso.datetime();

export const agentOsSchema = z.enum(['linux', 'windows']);
export type AgentOs = z.infer<typeof agentOsSchema>;

export const agentArchSchema = z.enum(['amd64', 'arm64']);
export type AgentArch = z.infer<typeof agentArchSchema>;

/** Mesmas engines do catálogo de métricas (E10-01). */
export const databaseEngineSchema = engineSchema;
export type DatabaseEngine = z.infer<typeof databaseEngineSchema>;

/** Versão semântica (`0.1.0`, `1.2.3-beta.1`). */
export const semverSchema = z
  .string()
  .max(64)
  .regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/);

/** Identificador de coletor: `<engine>.<nome>`, ex.: `sqlserver.sessions`. */
export const collectorIdSchema = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/);

/** Erro reportado pelo agente: código estável + mensagem já sem segredos nem texto de SQL. */
export const agentErrorSchema = z.object({
  code: z
    .string()
    .max(64)
    .regex(/^[A-Z][A-Z0-9_]*$/),
  message: z.string().max(500),
});
export type AgentError = z.infer<typeof agentErrorSchema>;
