import { timingSafeEqual } from 'node:crypto';
import type { AuthService } from '@advisor/auth';
import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { ApiConfig } from '../config';
import { AUTH_SERVICE, CONFIG } from '../tokens';
import {
  COOKIE_ACCESS,
  COOKIE_REFRESH,
  CSRF_HEADER,
  HOST_PREFIX,
  cookieNames,
  cookieSecure,
} from './cookies';

export interface AuthContext {
  userId: string;
  sessionId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export const PUBLIC_KEY = 'advisor:public';
export const SKIP_CSRF_KEY = 'advisor:skip-csrf';

/** Rota acessível sem sessão. Tudo o que não tem @Public exige login (seguro por padrão). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Rota que dispensa CSRF (só para endpoints que criam a sessão: cadastro, login, verificação). */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF_KEY, true);

export const CurrentAuth = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthContext => {
    const auth = ctx.switchToHttp().getRequest<Request>().auth;
    if (!auth)
      throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Não autenticado.');
    return auth;
  },
);

function flag(reflector: Reflector, key: string, ctx: ExecutionContext): boolean {
  return reflector.getAllAndOverride<boolean>(key, [ctx.getHandler(), ctx.getClass()]) === true;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF por double submit: em métodos que alteram estado, se o navegador mandou cookies de sessão,
 * o cabeçalho X-CSRF-Token precisa ser igual ao cookie de CSRF (`__Host-adv_csrf` em HTTPS,
 * `adv_csrf` em http), que um site de terceiros não lê.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly config: Pick<ApiConfig, 'COOKIE_SECURE'>,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method) || flag(this.reflector, SKIP_CSRF_KEY, ctx)) return true;
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    // Qualquer cookie de sessão, com ou sem prefixo, exige o CSRF (na dúvida, exige).
    const hasSession =
      cookies[COOKIE_ACCESS] || cookies[HOST_PREFIX + COOKIE_ACCESS] || cookies[COOKIE_REFRESH];
    if (!hasSession) return true;
    // O valor esperado vem só do cookie com o nome deste transporte: em HTTPS, só o `__Host-`,
    // que um subdomínio ou uma página em http não consegue plantar.
    const expected = cookies[cookieNames(cookieSecure(this.config, req)).csrf] ?? '';
    const got = req.header(CSRF_HEADER) ?? '';
    // Compara bytes, não caracteres: um cabeçalho com acento tem o mesmo .length e mais bytes,
    // e timingSafeEqual lançaria (500) em vez de recusar (403).
    const a = Buffer.from(expected);
    const b = Buffer.from(got);
    const ok = a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
    if (!ok)
      throw new AppError('forbidden', ErrorCodes.CSRF_INVALID, 'Token CSRF ausente ou inválido.');
    return true;
  }
}

/**
 * Autenticação pelo cookie de acesso (`__Host-adv_access` em HTTPS, `adv_access` em http); rotas
 * sem @Public exigem sessão válida e não revogada.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AUTH_SERVICE) private readonly auth: Pick<AuthService, 'authenticate'>,
    @Inject(CONFIG) private readonly config: Pick<ApiConfig, 'COOKIE_SECURE'>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (flag(this.reflector, PUBLIC_KEY, ctx)) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const name = cookieNames(cookieSecure(this.config, req)).access;
    const token = (req.cookies as Record<string, string | undefined> | undefined)?.[name];
    if (!token)
      throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Não autenticado.');
    req.auth = await this.auth.authenticate(token);
    return true;
  }
}
