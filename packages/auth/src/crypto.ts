import { createHash, randomBytes } from 'node:crypto';
import { Algorithm, hash, verify } from '@node-rs/argon2';

/** argon2id com os parâmetros mínimos recomendados pela OWASP (19 MiB, 2 iterações, 1 thread). */
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;
/**
 * Verifica contra um hash fictício: usado quando o e-mail não existe, para o tempo de resposta
 * não revelar quais contas existem.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('senha-ficticia-para-igualar-tempo');
  await verifyPassword(await dummyHash, password);
}

/** Token opaco (refresh, verificação de e-mail, convite): 256 bits, base64url. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Só o hash do token vai para o banco: vazamento da base não entrega tokens utilizáveis. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
