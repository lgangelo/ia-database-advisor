import { z } from 'zod';

/**
 * API de achados (E11-11): `/api/v1/orgs/:orgId/findings`. Os achados são produzidos pelo rule
 * engine (packages/diagnostics) no worker; a API só lê e muda o status manual.
 */

export const findingSeveritySchema = z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']);
export type FindingSeverity = z.infer<typeof findingSeveritySchema>;

export const findingStatusSchema = z.enum([
  'NEW',
  'OPEN',
  'ACKNOWLEDGED',
  'RESOLVED',
  'SUPPRESSED',
]);
export type FindingStatus = z.infer<typeof findingStatusSchema>;

/** Status "em aberto": tudo que ainda não foi resolvido. */
export const UNRESOLVED_FINDING_STATUSES = ['NEW', 'OPEN', 'ACKNOWLEDGED', 'SUPPRESSED'] as const;

export const findingDimensionSchema = z.enum([
  'disponibilidade',
  'performance',
  'concorrencia',
  'capacidade',
  'saude_operacional',
]);
export type FindingDimension = z.infer<typeof findingDimensionSchema>;

export const findingSummarySchema = z.object({
  id: z.uuid(),
  instanceId: z.uuid(),
  instanceName: z.string(),
  /** Só em problema do servidor (DB-014, DB-015, T-148): vale para todos os bancos dele. */
  server: z.object({ agentId: z.uuid(), name: z.string() }).optional(),
  engine: z.enum(['sqlserver', 'oracle', 'postgresql']),
  ruleId: z.string(),
  ruleVersion: z.number().int(),
  title: z.string(),
  summary: z.string(),
  subject: z.string(),
  severity: findingSeveritySchema,
  dimension: findingDimensionSchema,
  status: findingStatusSchema,
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  occurrences: z.number().int(),
  resolvedAt: z.string().nullable(),
  /** Só em problema aberto dentro de uma janela de manutenção: quando ela acaba (T-158). */
  maintenanceUntil: z.string().optional(),
});
export type FindingSummary = z.infer<typeof findingSummarySchema>;

export const findingEvidenceSchema = z.object({
  ref: z.string(),
  role: z.enum(['detected', 'escalated', 'resolved']),
  kind: z.enum(['series', 'absence', 'threshold', 'resolution']),
  description: z.string(),
  metric: z.string().nullable(),
  labels: z.record(z.string(), z.string()).nullable(),
  points: z.array(z.object({ t: z.number(), v: z.number() })).nullable(),
  values: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])).nullable(),
  truncated: z.boolean(),
  windowStart: z.string(),
  windowEnd: z.string(),
});
export type FindingEvidence = z.infer<typeof findingEvidenceSchema>;

export const findingDetailSchema = findingSummarySchema.extend({
  recommendation: z.string(),
  ruleSetVersion: z.number().int(),
  params: z.record(z.string(), z.object({ value: z.number(), provisional: z.boolean() })),
  statusChangedAt: z.string(),
  /** Nome de quem fez a última mudança manual; null se foi automática ou a pessoa saiu da organização. */
  statusChangedBy: z.string().nullable(),
  evidence: z.array(findingEvidenceSchema),
});
export type FindingDetail = z.infer<typeof findingDetailSchema>;

export const listFindingsQuerySchema = z.object({
  /** `open` (padrão) = não resolvidos; `resolved`; `all`. */
  state: z.enum(['open', 'resolved', 'all']).default('open'),
  /** Problemas do banco e os do servidor dele. */
  instanceId: z.uuid().optional(),
  /** Só os problemas do servidor deste agente (T-148). */
  agentId: z.uuid().optional(),
  severity: findingSeveritySchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
export type ListFindingsQuery = z.infer<typeof listFindingsQuerySchema>;

export const findingsCountsSchema = z.object({
  open: z.number().int(),
  bySeverity: z.record(findingSeveritySchema, z.number().int()),
  /** Último instante avaliado com achado gravado; null se nunca houve achado. */
  lastSeenAt: z.string().nullable(),
});
export type FindingsCounts = z.infer<typeof findingsCountsSchema>;

/**
 * Mudança manual de status. RESOLVED não está aqui: a resolução é automática e exige evidência
 * de uma avaliação sem o problema (E11-11). OPEN desfaz um reconhecimento ou silenciamento.
 */
export const updateFindingStatusRequestSchema = z.object({
  status: z.enum(['ACKNOWLEDGED', 'SUPPRESSED', 'OPEN']),
});
export type UpdateFindingStatusRequest = z.infer<typeof updateFindingStatusRequestSchema>;
