import { z } from 'zod';
import { agentArchSchema, agentOsSchema, databaseEngineSchema } from '../agent/common';
import { collectorStatusSchema } from '../agent/heartbeat';

/**
 * API de usuário para agentes e bancos (E09-02, E09-18): `/api/v1/orgs/:orgId/agents/...`.
 * O agente em si fala por `/agent/v1` (contrato em `../agent`).
 */

export const createAgentRequestSchema = z.object({
  name: z.string().trim().min(2, 'mínimo de 2 caracteres').max(80, 'máximo de 80 caracteres'),
  os: agentOsSchema,
});
export type CreateAgentRequest = z.infer<typeof createAgentRequestSchema>;

/**
 * Status derivado (nunca gravado à mão):
 * - pending_install: pré-cadastrado, ainda sem enrollment;
 * - online: heartbeat dentro de 3 intervalos;
 * - offline: já conectou, mas o heartbeat atrasou;
 * - revoked: revogado no app (credencial não vale mais).
 */
export const agentStatusSchema = z.enum(['pending_install', 'online', 'offline', 'revoked']);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const agentSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  os: agentOsSchema,
  status: agentStatusSchema,
  hostname: z.string().nullable(),
  arch: agentArchSchema.nullable(),
  osVersion: z.string().nullable(),
  agentVersion: z.string().nullable(),
  enrolledAt: z.string().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  /** Comando gerado e ainda não usado (só a validade; o token não é mostrado de novo). */
  pendingEnrollmentExpiresAt: z.string().nullable(),
  /** Último heartbeat: buffer e coletores. `null` antes do primeiro. */
  heartbeat: z
    .object({
      uptimeSeconds: z.number(),
      bufferBytes: z.number(),
      bufferOldestAt: z.string().nullable(),
      droppedBatches: z.number(),
      collectors: z.array(collectorStatusSchema),
    })
    .nullable(),
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;

/**
 * Resposta de `POST /orgs/:orgId/agents/:agentId/enrollments`. O token aparece só aqui, uma vez.
 * `installer.platforms` diz, por sistema, se o comando já instala (uma release pode sair só para
 * Linux, sem o certificado Authenticode do Windows). `installer.available` (algum sistema
 * disponível) e `installer.message` ficam por compatibilidade. Comando indisponível: a tela
 * avisa e não finge que ele funciona.
 */
export const installerPlatformSchema = z.object({
  available: z.boolean(),
  message: z.string(),
  /** Versão de teste, sem certificado de assinatura de código (D-24): a tela avisa. */
  test: z.boolean().optional(),
});
export type InstallerPlatform = z.infer<typeof installerPlatformSchema>;

export const agentEnrollmentResponseSchema = z.object({
  agentId: z.uuid(),
  enrollmentToken: z.string(),
  expiresAt: z.string(),
  installCommands: z.object({ linux: z.string(), windows: z.string() }),
  installer: z.object({
    available: z.boolean(),
    message: z.string(),
    platforms: z.object({ linux: installerPlatformSchema, windows: installerPlatformSchema }),
  }),
});
export type AgentEnrollmentResponse = z.infer<typeof agentEnrollmentResponseSchema>;

export const instanceEnvironmentSchema = z.enum(['production', 'staging', 'development', 'other']);
export type InstanceEnvironment = z.infer<typeof instanceEnvironmentSchema>;

export const createInstanceRequestSchema = z.object({
  name: z.string().trim().min(2, 'mínimo de 2 caracteres').max(120),
  engine: databaseEngineSchema,
  environment: instanceEnvironmentSchema,
  /** Vazio = padrão da organização. Limitado pela política (mínimo) e pelo contrato (15–3600). */
  collectionIntervalSeconds: z.number().int().min(15).max(3600).nullable().optional(),
});
export type CreateInstanceRequest = z.infer<typeof createInstanceRequestSchema>;

/**
 * Edição de banco. A engine só muda enquanto não houve coleta válida (409 INSTANCE_ENGINE_LOCKED
 * depois); o agente não muda (as credenciais do banco ficam só no servidor do agente).
 */
export const updateInstanceRequestSchema = z
  .object({
    name: z.string().trim().min(2, 'mínimo de 2 caracteres').max(120).optional(),
    engine: databaseEngineSchema.optional(),
    environment: instanceEnvironmentSchema.optional(),
    /** null = volta ao padrão da organização. */
    collectionIntervalSeconds: z.number().int().min(15).max(3600).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'nada para alterar' });
export type UpdateInstanceRequest = z.infer<typeof updateInstanceRequestSchema>;

export const databaseInstanceSchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  name: z.string(),
  engine: databaseEngineSchema,
  environment: instanceEnvironmentSchema,
  collectionIntervalSeconds: z.number().nullable(),
  createdAt: z.string(),
});
export type DatabaseInstance = z.infer<typeof databaseInstanceSchema>;
