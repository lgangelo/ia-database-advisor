/**
 * Assinatura HMAC das chamadas do agente (E09-03, ADR-0004). Funções puras: o cálculo do HMAC fica
 * em quem tem `crypto` (agente Go, `@advisor/agents`). Vetores de teste em
 * `fixtures/agent/hmac/v1-vectors.json`, validados pelos dois lados.
 *
 * Requisição assinada:
 *
 *   Authorization: Agent <agentId>.<assinatura>
 *   X-Agent-Timestamp: <segundos Unix>
 *   X-Agent-Nonce: <16–64 caracteres base64url, aleatório por requisição>
 *
 *   assinatura = base64url_sem_padding( HMAC-SHA256( chave = base64url_decode(secret), texto canônico ) )
 *
 * Texto canônico (linhas separadas por "\n", sem "\n" no fim):
 *
 *   ADV1-HMAC-SHA256
 *   <MÉTODO em maiúsculas>
 *   <alvo da requisição exatamente como enviado: caminho + "?" + query, se houver>
 *   <timestamp>
 *   <nonce>
 *   <SHA-256 em hex minúsculo dos bytes do corpo como trafegam (já comprimidos, se gzip); corpo vazio = hash de "">
 *
 * O servidor aceita timestamp a até `AGENT_CLOCK_SKEW_SECONDS` do relógio dele e recusa nonce já
 * visto nessa janela (anti-replay).
 */
export const AGENT_SIGNATURE_ALGORITHM = 'ADV1-HMAC-SHA256';
export const AGENT_AUTH_SCHEME = 'Agent';
export const AGENT_TIMESTAMP_HEADER = 'X-Agent-Timestamp';
export const AGENT_NONCE_HEADER = 'X-Agent-Nonce';
export const AGENT_CLOCK_SKEW_SECONDS = 300;

export const AGENT_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const AGENT_TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface AgentCanonicalInput {
  method: string;
  /** Caminho + query, como na linha de requisição HTTP (ex.: `/agent/v1/config`). */
  target: string;
  timestamp: string;
  nonce: string;
  bodySha256Hex: string;
}

export function agentCanonicalString(input: AgentCanonicalInput): string {
  return [
    AGENT_SIGNATURE_ALGORITHM,
    input.method.toUpperCase(),
    input.target,
    input.timestamp,
    input.nonce,
    input.bodySha256Hex.toLowerCase(),
  ].join('\n');
}

export function formatAgentAuthorization(agentId: string, signature: string): string {
  return `${AGENT_AUTH_SCHEME} ${agentId}.${signature}`;
}

/** Lê o cabeçalho `Authorization`. Formato inválido → `null` (o chamador responde 401). */
export function parseAgentAuthorization(
  header: string | undefined,
): { agentId: string; signature: string } | null {
  if (!header) return null;
  const match = /^Agent ([^.\s]+)\.(\S+)$/.exec(header.trim());
  if (!match) return null;
  const agentId = match[1]!.toLowerCase();
  const signature = match[2]!;
  if (!UUID_PATTERN.test(agentId) || !SIGNATURE_PATTERN.test(signature)) return null;
  return { agentId, signature };
}
