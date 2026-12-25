import { z } from 'zod';
import { AGENT_LIMITS, utcDateTimeSchema, uuidSchema } from './common';

/** Sessões por foto: só a origem da cadeia de bloqueio, as que seguram mais gente primeiro. */
export const MAX_BLOCKING_SESSIONS = 10;

/**
 * Texto vindo do servidor do cliente (usuário do banco, nome do programa). O programa é escolhido
 * por quem abre a conexão: não é confiável. Sem caracteres de controle, de formatação invisível
 * (inclui os que invertem a direção do texto), substitutos soltos, de uso privado ou separadores
 * de linha. O agente limpa e corta antes de enviar; aqui o que não cumpre é recusado.
 * Só exibir como texto: nunca em log, métrica, rótulo ou prompt de IA (T-123).
 */
export const clientTextSchema = z
  .string()
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]{1,128}$/u);

/** Uma origem do bloqueio: segura outras sessões e não espera por ninguém. */
export const blockingSessionSchema = z.strictObject({
  /**
   * Número da sessão na engine (pid, session_id; Oracle: `sid,serial`). null = quem segura não tem
   * sessão: transação preparada (PostgreSQL) ou distribuída órfã (SQL Server).
   */
  sessionId: z
    .string()
    .regex(/^[0-9]{1,10}(,[0-9]{1,10})?$/)
    .nullable(),
  user: clientTextSchema.nullable(),
  program: clientTextSchema.nullable(),
  /** Há quanto tempo a transação está aberta, na hora da foto. */
  transactionOpenMs: z.number().int().min(0).nullable(),
  /** true = sem executar nada e com a transação aberta. */
  idleInTransaction: z.boolean().nullable(),
  /** Sessões que esperam por esta, direta ou indiretamente. */
  blockedCount: z.number().int().min(1).max(1_000_000),
});
export type BlockingSession = z.infer<typeof blockingSessionSchema>;

/**
 * Foto de quem causa o bloqueio num banco (T-123). Nunca leva texto de consulta, máquina ou IP
 * (campo a mais recusa a foto). A plataforma guarda só a mais recente de cada banco.
 */
export const blockingSnapshotSchema = z.strictObject({
  instanceRef: uuidSchema,
  collectedAt: utcDateTimeSchema,
  sessions: z.array(blockingSessionSchema).min(1).max(MAX_BLOCKING_SESSIONS),
});
export type BlockingSnapshot = z.infer<typeof blockingSnapshotSchema>;

/** Lista `blocking` do lote: sempre junto de `items` (a coleta de locks vai no mesmo lote). */
export const blockingListSchema = z
  .array(blockingSnapshotSchema)
  .max(AGENT_LIMITS.maxItemsPerBatch);
