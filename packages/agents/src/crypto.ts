import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { agentCanonicalString, type AgentCanonicalInput } from '@advisor/contracts';

/** Token do comando de instalação: `aet_` + 256 bits em base64url. */
export function generateEnrollmentToken(): string {
  return `aet_${randomBytes(32).toString('base64url')}`;
}

/** Segredo individual do agente: 32 bytes em base64url (chave HMAC). */
export function generateAgentSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Só o SHA-256 do token vai para o banco. */
export function hashSecretToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Identifica a credencial sem revelá-la (auditoria, tela). */
export function secretFingerprint(secret: string): string {
  return createHash('sha256').update(Buffer.from(secret, 'base64url')).digest('hex').slice(0, 16);
}

export function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** Assinatura ADV1-HMAC-SHA256 (contrato em @advisor/contracts, T-31). */
export function signAgentRequest(secret: string, input: AgentCanonicalInput): string {
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(agentCanonicalString(input))
    .digest('base64url');
}

/** Comparação em tempo constante (tamanhos diferentes → falso, sem lançar). */
export function signaturesMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Chave da versão pedida não configurada: erro de operação, não credencial inválida. */
export class CredentialKeyUnavailableError extends Error {
  constructor(readonly keyVersion: number) {
    super(`chave de credencial v${keyVersion} indisponível`);
    this.name = 'CredentialKeyUnavailableError';
  }
}

/** A quem a credencial pertence: entra como dado associado (AAD) do AES-GCM. */
export interface CredentialOwner {
  organizationId: string;
  agentId: string;
}

const IV_LEN = 12;
const TAG_LEN = 16;
/** Segredo do agente: 32 bytes em base64url, sempre 43 caracteres (generateAgentSecret). */
const SECRET_LEN = 43;
const FORMAT_V2 = 0x02;

function ownerAad(owner: CredentialOwner): Buffer {
  return Buffer.from(
    `advisor.agent-credential.v2|${owner.organizationId}|${owner.agentId}`,
    'utf8',
  );
}

/**
 * Cifra o segredo do agente em repouso (AES-256-GCM). O servidor precisa do segredo em claro para
 * verificar o HMAC, então hash não serve; a chave fica fora do banco (`AGENT_CREDENTIAL_KEY`).
 * `keyVersion` (coluna própria) permite rotacionar a chave sem invalidar credenciais antigas.
 *
 * Formatos (o tamanho distingue sem ambiguidade, porque o segredo tem sempre 43 caracteres):
 * - v2 (atual, 72 bytes): 0x02 | iv(12) | tag(16) | texto cifrado, com organização e agente como
 *   dado associado: uma credencial copiada para a linha de outro agente ou de outra organização
 *   (por quem escreve no banco) não decifra.
 * - v1 (legado, 71 bytes): iv(12) | tag(16) | texto cifrado, sem dado associado. Só é lido;
 *   some quando o agente for reinstalado (enroll novo grava v2).
 */
export class CredentialCipher {
  private readonly keys: ReadonlyMap<number, Buffer>;

  constructor(
    keys: Record<number, string>,
    readonly currentVersion: number,
  ) {
    const map = new Map<number, Buffer>();
    for (const [v, b64] of Object.entries(keys)) {
      const key = Buffer.from(b64, 'base64');
      if (key.length !== 32) throw new Error(`chave de credencial v${v} precisa ter 32 bytes`);
      map.set(Number(v), key);
    }
    if (!map.has(currentVersion)) throw new Error('versão atual da chave de credencial ausente');
    this.keys = map;
  }

  encrypt(secret: string, owner: CredentialOwner): { ciphertext: Buffer; keyVersion: number } {
    if (secret.length !== SECRET_LEN) throw new Error('segredo do agente com tamanho inesperado');
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentVersion)!, iv);
    cipher.setAAD(ownerAad(owner));
    const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return {
      ciphertext: Buffer.concat([Buffer.from([FORMAT_V2]), iv, cipher.getAuthTag(), ct]),
      keyVersion: this.currentVersion,
    };
  }

  decrypt(ciphertext: Buffer, keyVersion: number, owner: CredentialOwner): string {
    const key = this.keys.get(keyVersion);
    if (!key) throw new CredentialKeyUnavailableError(keyVersion);
    let body: Buffer;
    let aad: Buffer | null;
    if (ciphertext.length === 1 + IV_LEN + TAG_LEN + SECRET_LEN && ciphertext[0] === FORMAT_V2) {
      body = ciphertext.subarray(1);
      aad = ownerAad(owner);
    } else if (ciphertext.length === IV_LEN + TAG_LEN + SECRET_LEN) {
      body = ciphertext;
      aad = null;
    } else {
      throw new Error('credencial cifrada em formato desconhecido');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_LEN));
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(body.subarray(IV_LEN, IV_LEN + TAG_LEN));
    return Buffer.concat([
      decipher.update(body.subarray(IV_LEN + TAG_LEN)),
      decipher.final(),
    ]).toString('utf8');
  }
}
