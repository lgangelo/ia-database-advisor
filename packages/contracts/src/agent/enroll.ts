import { z } from 'zod';
import { AGENT_LIMITS, agentArchSchema, agentOsSchema, semverSchema, uuidSchema } from './common';

/** Token de enrollment: `aet_` + 43 caracteres base64url (256 bits). Uso único, TTL curto. */
export const enrollmentTokenSchema = z.string().regex(/^aet_[A-Za-z0-9_-]{43}$/);

/** `POST /agent/v1/enroll` — único endpoint do agente sem assinatura HMAC (ainda não há credencial). */
export const agentEnrollRequestSchema = z.object({
  schemaVersion: z.literal(1),
  enrollmentToken: enrollmentTokenSchema,
  agent: z.object({
    hostname: z.string().min(1).max(253),
    os: agentOsSchema,
    /** Ex.: "Rocky Linux 10.0", "Windows Server 2022". Só informativo. */
    osVersion: z.string().max(200).optional(),
    arch: agentArchSchema,
    version: semverSchema,
  }),
});
export type AgentEnrollRequest = z.infer<typeof agentEnrollRequestSchema>;

/** Segredo individual do agente: 32 bytes em base64url (43 caracteres). Mostrado uma única vez. */
export const agentSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const agentEnrollResponseSchema = z.object({
  schemaVersion: z.literal(1),
  agentId: uuidSchema,
  credential: z.object({
    /** Fase mTLS (E09-15) acrescenta `certificate`. */
    type: z.literal('secret'),
    /** Chave HMAC (base64url de 32 bytes). Gravar só em arquivo protegido; nunca em log. */
    secret: agentSecretSchema,
  }),
  heartbeatIntervalSeconds: z
    .number()
    .int()
    .min(AGENT_LIMITS.minHeartbeatIntervalSeconds)
    .max(AGENT_LIMITS.maxHeartbeatIntervalSeconds),
});
export type AgentEnrollResponse = z.infer<typeof agentEnrollResponseSchema>;
