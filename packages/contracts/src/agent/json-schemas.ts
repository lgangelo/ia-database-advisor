import { z } from 'zod';
import { problemSchema } from '../http/problem';
import { agentConfigResponseSchema } from './config';
import { agentEnrollRequestSchema, agentEnrollResponseSchema } from './enroll';
import { agentHeartbeatRequestSchema, agentHeartbeatResponseSchema } from './heartbeat';
import { telemetryAcceptedResponseSchema, telemetryBatchSchema } from './telemetry';

/**
 * Mensagens do contrato do agente, por nome de arquivo (`schemas/agent/<nome>.schema.json` e
 * `fixtures/agent/{valid,invalid}/<nome>/`).
 */
export const agentMessageSchemas = {
  'enroll-request': agentEnrollRequestSchema,
  'enroll-response': agentEnrollResponseSchema,
  'heartbeat-request': agentHeartbeatRequestSchema,
  'heartbeat-response': agentHeartbeatResponseSchema,
  'config-response': agentConfigResponseSchema,
  'telemetry-batch': telemetryBatchSchema,
  'telemetry-accepted': telemetryAcceptedResponseSchema,
  problem: problemSchema,
} as const;
export type AgentMessageName = keyof typeof agentMessageSchemas;

const TITLES: Record<AgentMessageName, string> = {
  'enroll-request': 'POST /agent/v1/enroll — requisição',
  'enroll-response': 'POST /agent/v1/enroll — resposta 201',
  'heartbeat-request': 'POST /agent/v1/heartbeat — requisição',
  'heartbeat-response': 'POST /agent/v1/heartbeat — resposta 200',
  'config-response': 'GET /agent/v1/config — resposta 200',
  'telemetry-batch': 'POST /agent/v1/telemetry — requisição',
  'telemetry-accepted': 'POST /agent/v1/telemetry — resposta 202',
  problem: 'Erro (application/problem+json, RFC 9457)',
};

/** JSON Schema 2020-12 de cada mensagem, pronto para gravar em disco (determinístico). */
export function buildAgentJsonSchemas(): Record<AgentMessageName, Record<string, unknown>> {
  const out = {} as Record<AgentMessageName, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(agentMessageSchemas) as [
    AgentMessageName,
    z.ZodType,
  ][]) {
    const json = z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io: 'input',
      unrepresentable: 'throw',
    }) as Record<string, unknown>;
    out[name] = {
      $schema: json.$schema,
      $id: `https://schemas.advisor.local/agent/v1/${name}.schema.json`,
      title: TITLES[name],
      ...Object.fromEntries(Object.entries(json).filter(([k]) => k !== '$schema')),
    };
  }
  return out;
}

/** Texto gravado em disco: 2 espaços e quebra de linha final (o arquivo não passa pelo Prettier). */
export function serializeAgentJsonSchema(schema: Record<string, unknown>): string {
  return `${JSON.stringify(schema, null, 2)}\n`;
}
