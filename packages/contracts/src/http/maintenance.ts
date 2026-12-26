import { z } from 'zod';

/**
 * Janelas de manutenção (E10-28, T-158): `/api/v1/orgs/:orgId/maintenance-windows`. Durante a
 * janela o problema continua nas telas, marcado, e o alerta só sai se ele ainda estiver aberto no fim.
 */
export const maintenanceTargetSchema = z.object({
  /** `server` vale para a máquina e para todos os bancos dela. */
  type: z.enum(['instance', 'server']),
  id: z.uuid(),
});
export type MaintenanceTarget = z.infer<typeof maintenanceTargetSchema>;

/** Proteção técnica, não é limite de plano. */
export const MAX_MAINTENANCE_WINDOWS = 200;
export const MAX_MAINTENANCE_DAYS = 31;

const LOCAL = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
/** Data e hora no fuso da janela, sem deslocamento: `2026-12-27T22:00`. */
const localDateTime = z
  .string()
  .regex(LOCAL, 'use AAAA-MM-DDTHH:MM')
  // 31 de fevereiro viraria 3 de março.
  .refine((s) => {
    const t = Date.parse(`${s}:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().startsWith(s);
  }, 'data inválida');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

/** Nome IANA (`America/Sao_Paulo`) ou UTC. Deslocamento fixo não acompanha horário de verão. */
export const timezoneSchema = z
  .string()
  .max(64)
  .regex(/^(UTC|[A-Za-z]+(\/[A-Za-z0-9_+-]+){1,2})$/, 'fuso inválido')
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('pt-BR', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'fuso desconhecido');

export const maintenanceScheduleSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('once'),
      timezone: timezoneSchema,
      start: localDateTime,
      end: localDateTime,
    })
    .strict(),
  z
    .object({
      kind: z.literal('weekly'),
      timezone: timezoneSchema,
      /** 0 = domingo. É o dia em que a janela começa. */
      weekdays: z
        .array(z.number().int().min(0).max(6))
        .min(1, 'escolha pelo menos um dia')
        .max(7)
        .transform((d) => [...new Set(d)].sort((a, b) => a - b)),
      startTime: time,
      /** Menor que o início = termina no dia seguinte. */
      endTime: time,
    })
    .strict(),
]);
export type MaintenanceSchedule = z.infer<typeof maintenanceScheduleSchema>;

export const saveMaintenanceWindowRequestSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'informe um nome')
      .max(80, 'no máximo 80 caracteres')
      .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), 'caractere inválido'),
    target: maintenanceTargetSchema,
    schedule: maintenanceScheduleSchema,
  })
  .strict()
  .superRefine(({ schedule: s }, ctx) => {
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: ['schedule', field], message });
    if (s.kind === 'weekly') {
      if (s.startTime === s.endTime) issue('endTime', 'o fim precisa ser diferente do início');
      return;
    }
    const ms = Date.parse(`${s.end}:00Z`) - Date.parse(`${s.start}:00Z`);
    if (ms <= 0) issue('end', 'o fim precisa ser depois do início');
    else if (ms > MAX_MAINTENANCE_DAYS * 86_400_000) {
      issue('end', `no máximo ${MAX_MAINTENANCE_DAYS} dias`);
    }
  });
export type SaveMaintenanceWindowRequest = z.infer<typeof saveMaintenanceWindowRequestSchema>;

export const maintenanceWindowSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  target: maintenanceTargetSchema.extend({ name: z.string() }),
  schedule: maintenanceScheduleSchema,
  /** `ended` só existe na janela única. */
  state: z.enum(['scheduled', 'active', 'ended']),
  /** Fim da ocorrência em curso (ISO), quando `active`. */
  activeUntil: z.string().nullable(),
  /** Quem criou; null se a pessoa saiu da organização. */
  createdBy: z.string().nullable(),
});
export type MaintenanceWindow = z.infer<typeof maintenanceWindowSchema>;

export const listMaintenanceWindowsResponseSchema = z.object({
  items: z.array(maintenanceWindowSchema),
});
export type ListMaintenanceWindowsResponse = z.infer<typeof listMaintenanceWindowsResponseSchema>;
