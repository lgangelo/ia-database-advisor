import { z } from 'zod';
import {
  AGENT_LIMITS,
  RESERVED_METRIC_LABELS,
  collectorIdSchema,
  semverSchema,
  utcDateTimeSchema,
  uuidSchema,
} from './common';
import { MAX_LABEL_VALUE_LENGTH, metricTypeSchema, metricUnitSchema } from '../metrics/catalog';

const reserved: ReadonlySet<string> = new Set(RESERVED_METRIC_LABELS);

/** Nome de métrica no formato Prometheus, só minúsculas: `db_active_sessions`. */
export const telemetryMetricNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,99}$/);

/**
 * Nome de rótulo. Os reservados (`organization_id`, `instance_id`…) são injetados pelo backend e
 * recusados aqui; no JSON Schema a mesma regra vira `not.enum` (sem lookahead, que o RE2 não tem).
 */
export const telemetryLabelNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .refine((name) => !reserved.has(name), { message: 'rótulo reservado (injetado pelo servidor)' })
  .meta({ not: { enum: [...RESERVED_METRIC_LABELS] } });

export const telemetryLabelsSchema = z
  .record(telemetryLabelNameSchema, z.string().min(1).max(MAX_LABEL_VALUE_LENGTH))
  .refine((labels) => Object.keys(labels).length <= AGENT_LIMITS.maxLabelsPerMetric, {
    message: `no máximo ${AGENT_LIMITS.maxLabelsPerMetric} rótulos`,
  })
  .meta({ maxProperties: AGENT_LIMITS.maxLabelsPerMetric });

export const telemetrySampleSchema = z.object({
  name: telemetryMetricNameSchema,
  /** Counters vão crus; deltas e taxas são calculados na consulta (`rate`/`increase`). */
  type: metricTypeSchema,
  value: z.number(),
  /** Unidade do catálogo (E10-01); a ingestão confere se bate com a métrica. */
  unit: metricUnitSchema,
  labels: telemetryLabelsSchema,
});
export type TelemetrySample = z.infer<typeof telemetrySampleSchema>;

export const telemetryItemSchema = z.object({
  /** Instância registrada e associada a este agente. */
  instanceRef: uuidSchema,
  collector: collectorIdSchema,
  collectedAt: utcDateTimeSchema,
  metrics: z.array(telemetrySampleSchema).min(1).max(AGENT_LIMITS.maxSamplesPerBatch),
});
export type TelemetryItem = z.infer<typeof telemetryItemSchema>;

/**
 * `POST /agent/v1/telemetry` (assinado; corpo opcionalmente com `Content-Encoding: gzip`).
 * Regras só do servidor: total de amostras ≤ `maxSamplesPerBatch`, `instanceRef` do próprio agente,
 * métrica e rótulos conforme o catálogo (E10-01), cardinalidade por instância.
 */
export const telemetryBatchSchema = z.object({
  schemaVersion: z.literal(1),
  /** UUID gerado pelo agente; reenviar o mesmo lote usa o mesmo `batchId` (idempotência). */
  batchId: uuidSchema,
  sentAt: utcDateTimeSchema,
  agentVersion: semverSchema,
  items: z.array(telemetryItemSchema).min(1).max(AGENT_LIMITS.maxItemsPerBatch),
});
export type TelemetryBatch = z.infer<typeof telemetryBatchSchema>;

export const telemetryAcceptedResponseSchema = z.object({
  schemaVersion: z.literal(1),
  batchId: uuidSchema,
  /** `true` quando o lote já tinha sido recebido (nada foi gravado de novo). */
  duplicate: z.boolean(),
  /** Amostras gravadas. */
  samples: z.number().int().min(0),
  /** Amostras descartadas por excesso de séries novas no banco (cardinalidade). Não reenviar. */
  droppedSamples: z.number().int().min(0),
});
export type TelemetryAcceptedResponse = z.infer<typeof telemetryAcceptedResponseSchema>;

/** Total de amostras de um lote (regra do servidor: ≤ `maxSamplesPerBatch`). */
export function countSamples(batch: Pick<TelemetryBatch, 'items'>): number {
  return batch.items.reduce((sum, item) => sum + item.metrics.length, 0);
}
