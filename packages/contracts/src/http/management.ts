import { z } from 'zod';
import { databaseInstanceSchema, instanceEnvironmentSchema } from './agents';
import { backupStatusSchema } from './dashboard';
import { findingSummarySchema } from './findings';

/**
 * Painel de gestão (T-132): o que quem decide precisa saber, em 7 ou 30 dias. Só reorganiza o que
 * já existe: achados gravados, métricas da organização e o histórico de backup. Nenhum limiar novo
 * e nada de "está bem" quando falta dado.
 */
export const managementPeriodSchema = z.enum(['7d', '30d']);
export type ManagementPeriod = z.infer<typeof managementPeriodSchema>;

export const managementQuerySchema = z.object({
  period: managementPeriodSchema.default('30d'),
  instanceId: z.uuid().optional(),
  environment: instanceEnvironmentSchema.optional(),
});
export type ManagementQuery = z.infer<typeof managementQuerySchema>;

/** Pior situação de um banco num trecho de 24 h. `no_data` = sem coleta e sem problema gravado. */
export const managementDayStateSchema = z.enum(['ok', 'attention', 'problem', 'down', 'no_data']);
export type ManagementDayState = z.infer<typeof managementDayStateSchema>;

export const managementSystemSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  engine: databaseInstanceSchema.shape.engine,
  environment: instanceEnvironmentSchema,
  days: z.array(managementDayStateSchema),
  /** Tempo com problema alto ou crítico aberto, sem somar duas vezes o que se sobrepõe. */
  affectedMs: z.number(),
  downMs: z.number(),
  /** Tamanho somado dos bancos na última medida; null sem medida. */
  sizeBytes: z.number().nullable(),
  /** null = a verificação de backup não existe para este banco ou ainda não chegou. */
  backups: z.array(backupStatusSchema).nullable(),
});
export type ManagementSystem = z.infer<typeof managementSystemSchema>;

export const managementDiskSchema = z.object({
  agentId: z.uuid(),
  agentName: z.string(),
  mount: z.string(),
  sizeBytes: z.number(),
  usedBytes: z.number(),
  /** Nesse ritmo, quanto falta para encher; null = não cresce ou há menos de 3 dias de medida. */
  fullInMs: z.number().nullable(),
});
export type ManagementDisk = z.infer<typeof managementDiskSchema>;

export const managementOverviewSchema = z.object({
  period: managementPeriodSchema,
  startMs: z.number(),
  endMs: z.number(),
  generatedAt: z.string(),
  /** false = parte das métricas não respondeu; os achados continuam valendo. */
  metricsAvailable: z.boolean(),
  systems: z.array(managementSystemSchema),
  /** Problemas altos e críticos em aberto, do mais grave ao mais antigo (no máximo 20). */
  urgent: z.array(findingSummarySchema),
  problems: z.object({
    /** Um valor por trecho de 24 h (severidade média ou maior). */
    opened: z.array(z.number().int()),
    resolved: z.array(z.number().int()),
    /** Tempo médio até resolver os que se resolveram no período. */
    meanResolveMs: z.number().nullable(),
    /** Mesmos números no período anterior; null se ainda não monitorávamos. */
    previous: z
      .object({ resolved: z.number().int(), opened: z.number().int(), affectedMs: z.number() })
      .nullable(),
  }),
  /** Espaço de todos os bancos somados, [início do trecho, bytes]. */
  storage: z.array(z.tuple([z.number(), z.number().nullable()])),
  disks: z.array(managementDiskSchema),
});
export type ManagementOverview = z.infer<typeof managementOverviewSchema>;
