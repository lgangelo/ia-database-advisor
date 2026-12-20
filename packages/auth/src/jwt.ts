import { ErrorCodes } from '@advisor/contracts';
import { AppError, type Clock } from '@advisor/core';
import { SignJWT, jwtVerify } from 'jose';

export interface AccessClaims {
  userId: string;
  sessionId: string;
}

const ISSUER = 'advisor-api';
const AUDIENCE = 'advisor-app';

/** Access token curto (HS256). Nunca acessível ao JavaScript do navegador: vai em cookie HttpOnly. */
export class AccessTokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly clock: Clock,
    private readonly ttlSec: number,
  ) {
    if (secret.length < 32) throw new Error('JWT secret precisa de pelo menos 32 caracteres');
    this.key = new TextEncoder().encode(secret);
  }

  async sign(claims: AccessClaims): Promise<string> {
    const now = Math.floor(this.clock.now().getTime() / 1000);
    return new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + this.ttlSec)
      .sign(this.key);
  }

  async verify(token: string): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: this.clock.now(),
      });
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string')
        throw new Error('claims');
      return { userId: payload.sub, sessionId: payload.sid };
    } catch {
      throw new AppError(
        'unauthenticated',
        ErrorCodes.AUTH_UNAUTHENTICATED,
        'Sessão inválida ou expirada.',
      );
    }
  }
}
