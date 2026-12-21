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

/**
 * Cifra o segredo do agente em repouso (AES-256-GCM). O servidor precisa do segredo em claro para
 * verificar o HMAC, então hash não serve; a chave fica fora do banco (`AGENT_CREDENTIAL_KEY`).
 * Formato: versão da chave em coluna própria; bytes = iv(12) | tag(16) | texto cifrado.
 * `keyVersion` permite rotacionar a chave sem invalidar credenciais antigas.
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

  encrypt(secret: string): { ciphertext: Buffer; keyVersion: number } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentVersion)!, iv);
    const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return {
      ciphertext: Buffer.concat([iv, cipher.getAuthTag(), ct]),
      keyVersion: this.currentVersion,
    };
  }

  decrypt(ciphertext: Buffer, keyVersion: number): string {
    const key = this.keys.get(keyVersion);
    if (!key) throw new Error(`chave de credencial v${keyVersion} indisponível`);
    const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
    decipher.setAuthTag(ciphertext.subarray(12, 28));
    return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString(
      'utf8',
    );
  }
}
