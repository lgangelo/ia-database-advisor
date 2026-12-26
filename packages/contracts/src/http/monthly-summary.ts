import { z } from 'zod';
import { MONTH_PATTERN } from '../month';
import { databaseInstanceSchema, instanceEnvironmentSchema } from './agents';
import { findingSeveritySchema } from './findings';
import { coverageLevelSchema } from './reports';

/**
 * Resumo mensal para gestores (E10-33, T-167 a T-170): `/api/v1/orgs/:orgId/monthly-summary`.
 * O mês encerrado é um retrato gravado que não muda mais; o mês em andamento é calculado na hora.
 * Sem dado, o campo é `null` e a tela diz que faltou: nada aqui é estimado nem escrito por IA.
 */
export const MONTHLY_SUMMARY_VERSION = 1;

export const summaryMonthSchema = z.string().regex(MONTH_PATTERN, 'use o formato AAAA-MM');

/** Mesmos estados de `backupState` (packages/contracts/src/backup.ts). */
export const backupStateSchema = z.enum(['ok', 'new', 'missing', 'old', 'failed', 'late', 'log']);

export const monthlyBackupsSchema = z.object({
  /** Dia (`AAAA-MM-DD`) da última verificação do mês. */
  day: z.string(),
  total: z.number().int(),
  ok: z.number().int(),
  /** Banco criado há pouco: a rotina ainda não teve tempo de passar por ele. */
  fresh: z.number().int(),
  /** Os que não estavam em dia nesse dia, do pior ao melhor (no máximo 5). */
  worst: z.array(z.object({ name: z.string(), state: backupStateSchema })),
  /** Dias do mês com verificação e, deles, quantos tiveram algum backup fora do prazo. */
  daysChecked: z.number().int(),
  daysBad: z.number().int(),
});
export type MonthlyBackups = z.infer<typeof monthlyBackupsSchema>;

export const monthlyBankSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  engine: databaseInstanceSchema.shape.engine,
  environment: instanceEnvironmentSchema,
  /** Dia do cadastro, só quando foi no meio do mês. */
  addedOn: z.string().nullable(),
  /** Quanto do tempo esperado teve coleta. As faixas são as do laudo técnico (T-114). */
  coverage: z.object({
    level: coverageLevelSchema,
    ratio: z.number().nullable(),
    observedMs: z.number(),
    /** Dias sem leitura guardada (métricas indisponíveis ou antes de o resumo existir). */
    unreadDays: z.number().int(),
    /** Última coleta do mês. */
    lastSampleAt: z.string().nullable(),
  }),
  /** null = nenhuma verificação no mês. */
  uptime: z.object({ ratio: z.number(), downMs: z.number() }).nullable(),
  /** Última medida do mês; `growthBytes` null com menos de dois dias medidos. */
  size: z
    .object({
      bytes: z.number(),
      day: z.string(),
      growthBytes: z.number().nullable(),
      /** Primeiro dia medido: o crescimento é contado a partir dele. */
      since: z.string(),
    })
    .nullable(),
  /** null = a verificação de backup não existe para este banco ou não chegou no mês. */
  backups: monthlyBackupsSchema.nullable(),
});
export type MonthlyBank = z.infer<typeof monthlyBankSchema>;

export const monthlyTotalsSchema = z.object({
  /** Gravidade média ou maior, sem os silenciados: a mesma conta do painel Gestão (T-132). */
  opened: z.number().int(),
  resolved: z.number().int(),
  openAtEnd: z.number().int(),
  meanResolveMs: z.number().nullable(),
  /** Soma dos bancos; null = nenhuma verificação. */
  downMs: z.number().nullable(),
  uptimeRatio: z.number().nullable(),
  sizeBytes: z.number().nullable(),
  growthBytes: z.number().nullable(),
  banks: z.number().int(),
  /** Todos os bancos acompanhados o mês inteiro, com boa cobertura. */
  complete: z.boolean(),
});
export type MonthlyTotals = z.infer<typeof monthlyTotalsSchema>;

/** Um ponto de atenção: problemas iguais em vários bancos contam como um só. */
export const monthlyAttentionSchema = z.object({
  title: z.string(),
  meaning: z.string(),
  /** Orientação da regra (packages/diagnostics), do caso mais grave. */
  action: z.string(),
  severity: findingSeveritySchema,
  /** Bancos ou servidores, no máximo 3; `more` conta os demais. */
  where: z.array(z.string()),
  more: z.number().int(),
  since: z.string(),
  acknowledged: z.boolean(),
  findingId: z.uuid(),
});
export type MonthlyAttention = z.infer<typeof monthlyAttentionSchema>;

export const monthlySummarySchema = z.object({
  version: z.literal(MONTHLY_SUMMARY_VERSION),
  month: summaryMonthSchema,
  timeZone: z.string(),
  organizationName: z.string(),
  /** false = mês em andamento: números parciais, sem comparação. */
  closed: z.boolean(),
  generatedAt: z.string(),
  startMs: z.number(),
  /** Fim do mês (exclusivo). */
  endMs: z.number(),
  /** Até onde vão as medidas dos bancos (exclusivo). Igual a `endMs` no mês encerrado. */
  measuredUntilMs: z.number(),
  totals: monthlyTotalsSchema,
  /** Silenciados pela equipe que seguiam abertos: ficam fora das contas. */
  suppressed: z.number().int(),
  /** Mês anterior, do retrato gravado; null se não há. */
  previous: monthlyTotalsSchema.extend({ month: summaryMonthSchema }).nullable(),
  attention: z.array(monthlyAttentionSchema),
  banks: z.array(monthlyBankSchema),
});
export type MonthlySummary = z.infer<typeof monthlySummarySchema>;

export const monthlySummaryListSchema = z.object({
  /** Do mais novo ao mais antigo. O mês em andamento vem primeiro, com `closed: false`. */
  months: z.array(z.object({ month: summaryMonthSchema, closed: z.boolean() })),
  email: z.object({
    /** O envio de e-mail está configurado nesta plataforma? */
    available: z.boolean(),
    /** A pessoa que pergunta pediu para receber (desligado por padrão). */
    enabled: z.boolean(),
  }),
});
export type MonthlySummaryList = z.infer<typeof monthlySummaryListSchema>;

export const monthlySummaryEmailRequestSchema = z.object({ enabled: z.boolean() }).strict();
export type MonthlySummaryEmailRequest = z.infer<typeof monthlySummaryEmailRequestSchema>;
