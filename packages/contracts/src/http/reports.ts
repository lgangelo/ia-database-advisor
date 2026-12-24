import { z } from 'zod';
import { databaseInstanceSchema } from './agents';
import { findingEvidenceSchema, findingSummarySchema } from './findings';

/**
 * Laudo técnico exportável v1 (D-06, T-114): `GET /api/v1/orgs/:orgId/instances/:id/report`.
 * A montagem (packages/diagnostics/src/report) só lê pelo MetricsQueryService e pelos achados,
 * com escopo de organização; a apresentação (página de impressão do app, ou um PDF no servidor
 * no futuro) só formata este objeto. Nada aqui é conclusão de IA: o resumo é montado por regras.
 */

export const REPORT_VERSION = 1;

export const reportRangeSchema = z.enum(['24h', '7d', '30d']);
export type ReportRange = z.infer<typeof reportRangeSchema>;

const DAY = 24 * 60 * 60_000;
export const REPORT_RANGES: Record<ReportRange, number> = {
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
};

export const technicalReportQuerySchema = z.object({
  range: reportRangeSchema.default('7d'),
});
export type TechnicalReportQuery = z.infer<typeof technicalReportQuerySchema>;

/**
 * Faixas de cobertura (provisórias, T-114): abaixo de `low` o laudo não conclui nada sobre a saúde;
 * entre `low` e `good` conclui com ressalva.
 */
export const REPORT_COVERAGE = { good: 0.9, low: 0.5 } as const;
export const coverageLevelSchema = z.enum(['none', 'low', 'partial', 'good']);
export type CoverageLevel = z.infer<typeof coverageLevelSchema>;

const gapSchema = z.object({ startMs: z.number(), endMs: z.number() });

export const reportCollectorSchema = z.object({
  collector: z.string(),
  cycle: z.enum(['fast', 'slow']),
  intervalMs: z.number(),
  samples: z.number().int(),
  /** Fração do período observado com coleta (null: coletor sem período esperado). */
  coveredRatio: z.number().nullable(),
  gapCount: z.number().int(),
  longestGapMs: z.number(),
  lastSampleAt: z.string().nullable(),
  /** Estado no último heartbeat (null: o agente não informou o coletor). */
  state: z.enum(['starting', 'ok', 'error', 'disabled']).nullable(),
});
export type ReportCollector = z.infer<typeof reportCollectorSchema>;

export const reportDatabaseSizeSchema = z.object({
  database: z.string(),
  firstBytes: z.number(),
  lastBytes: z.number(),
  firstAt: z.string(),
  lastAt: z.string(),
  growthBytes: z.number(),
  /** Só com pelo menos 6 h entre a primeira e a última amostra. */
  growthPerDayBytes: z.number().nullable(),
});
export type ReportDatabaseSize = z.infer<typeof reportDatabaseSizeSchema>;

export const reportFindingSchema = findingSummarySchema.extend({
  recommendation: z.string(),
  ruleSetVersion: z.number().int(),
  /** Evidências mais recentes, sem os pontos da série (o laudo cita valores, não plota). */
  evidence: z.array(findingEvidenceSchema.omit({ points: true })),
  evidenceTruncated: z.boolean(),
});
export type ReportFinding = z.infer<typeof reportFindingSchema>;

export const reportLimitationSchema = z.object({
  kind: z.enum(['permission', 'extension', 'collector_error', 'no_data', 'rule', 'scope']),
  subject: z.string(),
  text: z.string(),
});
export type ReportLimitation = z.infer<typeof reportLimitationSchema>;

export const reportRuleSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  title: z.string(),
  /** false: nenhuma métrica de que a regra precisa chegou nas últimas 24 h do período. */
  evaluable: z.boolean(),
  missingMetrics: z.array(z.string()),
});
export type ReportRule = z.infer<typeof reportRuleSchema>;

export const technicalReportSchema = z.object({
  reportVersion: z.literal(REPORT_VERSION),
  generatedAt: z.string(),
  organizationName: z.string(),
  instance: databaseInstanceSchema,
  period: z.object({
    range: reportRangeSchema,
    startMs: z.number(),
    endMs: z.number(),
    /** Início do período observado: o mais tarde entre o início pedido e o cadastro do banco. */
    observedFromMs: z.number(),
  }),
  summary: z.object({
    /** false quando a cobertura não permite afirmar nada sobre a saúde do banco. */
    conclusive: z.boolean(),
    headline: z.string(),
    points: z.array(z.string()),
  }),
  coverage: z.object({
    level: coverageLevelSchema,
    ratio: z.number().nullable(),
    firstSampleAt: z.string().nullable(),
    lastSampleAt: z.string().nullable(),
    collectors: z.array(reportCollectorSchema),
    /** Maiores lacunas do banco (sem nenhum coletor rápido enviando), da maior para a menor. */
    gaps: z.array(gapSchema),
    gapCount: z.number().int(),
  }),
  availability: z.object({
    samples: z.number().int(),
    /** Fração das verificações com o banco no ar (null: sem verificação no período). */
    upRatio: z.number().nullable(),
    downtimeMs: z.number().nullable(),
    lastDownAt: z.string().nullable(),
  }),
  capacity: z.object({
    databases: z.array(reportDatabaseSizeSchema),
    databasesTruncated: z.boolean(),
    connections: z.object({
      peak: z.number().nullable(),
      peakAt: z.string().nullable(),
      usableMax: z.number().nullable(),
      peakUsageRatio: z.number().nullable(),
    }),
    tablespaces: z.array(z.object({ subject: z.string(), usedRatio: z.number(), at: z.string() })),
  }),
  findings: z.object({
    open: z.array(reportFindingSchema),
    acknowledged: z.array(reportFindingSchema),
    suppressed: z.array(reportFindingSchema),
    resolved: z.array(reportFindingSchema),
    /** Total por grupo antes do corte (o laudo lista no máximo `REPORT_MAX_FINDINGS`). */
    totals: z.object({
      open: z.number().int(),
      acknowledged: z.number().int(),
      suppressed: z.number().int(),
      resolved: z.number().int(),
    }),
    truncated: z.boolean(),
  }),
  rules: z.array(reportRuleSchema),
  ruleSetVersion: z.number().int(),
  limitations: z.array(reportLimitationSchema),
});
export type TechnicalReport = z.infer<typeof technicalReportSchema>;

/** Máximo de achados listados no laudo (somando os grupos); o total aparece mesmo assim. */
export const REPORT_MAX_FINDINGS = 200;
/** Evidências por achado no laudo (as mais recentes). */
export const REPORT_MAX_EVIDENCE = 5;
